import type { TimelineStatus } from '@/common/types/commerce.types'
import { stepsTo, type CarrierTarget } from '../lib/timeline-path'
import { CANCEL_REQUESTED_CODE } from './shipment-cancellation.service'
import {
  dedupeKeyFor,
  parseWebhookPayload,
  planWebhookEvent,
  shipmentRefOf,
  verifyTerminalSignature,
  type ShipmentPlan,
  type TerminalWebhookPayload,
} from '../lib/webhook-events'
import type {
  ShipmentItemRow,
  ShipmentPatch,
  ShipmentRecord,
} from '../repositories/order-shipment.repository'
import type { ReturnRecord } from '../repositories/order-return.repository'
import type { StoredWebhookEvent, WebhookEventStatus } from '../repositories/terminal-webhook-event.repository'

export type ReceiveResult = 'ACCEPTED' | 'INVALID_SIGNATURE' | 'MALFORMED'

export interface WebhookDeps {
  secret: string
  events: {
    insertIfNew(input: {
      dedupeKey: string
      event: string
      shipmentRef: string | null
      payload: unknown
    }): Promise<{ id: string; duplicate: boolean; status: WebhookEventStatus }>
    findById(id: string): Promise<StoredWebhookEvent | undefined>
    markSettled(id: string, status: 'PROCESSED' | 'IGNORED', outcome: string): Promise<void>
    markFailed(id: string, attempts: number, error: string): Promise<void>
  }
  enqueue(eventId: string): Promise<void>
  shipments: {
    findByTerminalShipmentId(ref: string): Promise<ShipmentRecord | undefined>
    update(id: string, patch: ShipmentPatch): Promise<void>
    listItems(orderId: string, sellerId: string): Promise<ShipmentItemRow[]>
  }
  advance(input: {
    physicalId: string
    target: CarrierTarget
    notes: string
    metadata?: Record<string, unknown>
  }): Promise<{ applied: TimelineStatus[] }>
  syncTracking(physicalIds: string[], tracking: { trackingNumber: string; trackingUrl: string | null }): Promise<void>
  alertAdmins(shipment: ShipmentRecord, body: string, metadata?: Record<string, unknown>): Promise<void>
  adjustments: {
    record(input: {
      shipmentId: string
      kind: 'RECONCILIATION' | 'HUB_ISSUE'
      event: string
      reference: string
      amount: number
      currency: string
      details: Record<string, unknown>
    }): Promise<{ created: boolean }>
  }
  lockShipment(ref: string): Promise<(() => Promise<void>) | null>
  returns: {
    findByTerminalShipmentId(ref: string): Promise<ReturnRecord | undefined>
    handle(
      record: ReturnRecord,
      plan: ShipmentPlan,
      payload: TerminalWebhookPayload,
    ): Promise<{ status: 'PROCESSED' | 'IGNORED'; outcome: string }>
  }
}

export class ShipmentBusyError extends Error {
  constructor(ref: string) {
    super(`Shipment ${ref} is being processed by another worker`)
  }
}

const OPEN_BOOKING_STATUSES: ReadonlySet<string> = new Set([
  'PENDING_BOOKING',
  'BOOKING',
  'NEEDS_ADDRESS_FIX',
  'AWAITING_FUNDING',
  'FAILED',
])
const LIVE_PROVIDER_STATUSES: ReadonlySet<string> = new Set(['confirmed', 'in-transit', 'delivered', 'returned'])

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function createTerminalWebhookService(deps: WebhookDeps) {
  async function reconcileBooked(shipment: ShipmentRecord, payload: TerminalWebhookPayload): Promise<ShipmentRecord> {
    const { data } = payload
    if (
      !OPEN_BOOKING_STATUSES.has(shipment.status) ||
      !payload.event.startsWith('shipment.') ||
      !LIVE_PROVIDER_STATUSES.has(String(data['status']))
    ) {
      return shipment
    }

    const patch: ShipmentPatch = {
      status: 'BOOKED',
      lastError: null,
      lastErrorCode: null,
      ...(typeof data['tracking_number'] === 'string' ? { trackingNumber: data['tracking_number'] } : {}),
      ...(typeof data['extras']?.['tracking_url'] === 'string' ? { trackingUrl: data['extras']['tracking_url'] } : {}),
      ...(typeof data['extras']?.['shipping_label_url'] === 'string' ? { labelUrl: data['extras']['shipping_label_url'] } : {}),
    }
    await deps.shipments.update(shipment.id, patch)
    return { ...shipment, status: 'BOOKED' }
  }

  async function advanceItems(
    shipment: ShipmentRecord,
    items: ShipmentItemRow[],
    target: CarrierTarget,
    notes: string,
  ): Promise<{ moved: number; skipped: number }> {
    let moved = 0
    let skipped = 0
    const failures: unknown[] = []

    for (const item of items) {
      const steps = stepsTo(item.timelineStatus as TimelineStatus, target)
      if (steps === null) {
        skipped++
        continue
      }
      if (steps.length === 0) continue

      try {
        await deps.advance({
          physicalId: item.physicalId,
          target,
          notes,
          metadata: { shipment_id: shipment.id, terminal_shipment_id: shipment.terminalShipmentId },
        })
        moved++
      } catch (error) {
        failures.push(error)
      }
    }

    if (failures.length > 0) throw failures[0]
    return { moved, skipped }
  }

  async function apply(
    plan: ShipmentPlan,
    shipment: ShipmentRecord,
    payload: TerminalWebhookPayload,
  ): Promise<{ status: 'PROCESSED' | 'IGNORED'; outcome: string }> {
    switch (plan.kind) {
      case 'NONE':
        return { status: 'IGNORED', outcome: plan.reason }

      case 'ALERT':
        await deps.alertAdmins(shipment, plan.summary, { event: payload.event })
        return { status: 'PROCESSED', outcome: 'ADMINS_ALERTED' }

      case 'ADJUSTMENT': {
        const { created } = await deps.adjustments.record({
          shipmentId: shipment.id,
          event: payload.event,
          ...plan.adjustment,
        })
        if (!created) return { status: 'IGNORED', outcome: 'ADJUSTMENT_ALREADY_RECORDED' }
        await deps.alertAdmins(shipment, plan.summary, { event: payload.event })
        return { status: 'PROCESSED', outcome: 'ADJUSTMENT_RECORDED' }
      }

      case 'TRACKING_UPDATED': {
        const items = await deps.shipments.listItems(shipment.orderId, shipment.sellerId)
        await deps.shipments.update(shipment.id, {
          trackingNumber: plan.change.trackingNumber,
          trackingUrl: plan.change.trackingUrl,
          labelUrl: plan.change.labelUrl,
        })
        await deps.syncTracking(
          items.map((item) => item.physicalId),
          { trackingNumber: plan.change.trackingNumber, trackingUrl: plan.change.trackingUrl },
        )
        await deps.alertAdmins(shipment, 'The carrier waybill was replaced after a hub correction; reprint the label.', {
          event: payload.event,
        })
        return { status: 'PROCESSED', outcome: 'TRACKING_REPLACED' }
      }

      case 'CANCELLED': {
        if (shipment.status === 'CANCELLED' || shipment.lastErrorCode === CANCEL_REQUESTED_CODE) {
          return { status: 'IGNORED', outcome: 'CANCELLED_BY_US' }
        }

        const items = await deps.shipments.listItems(shipment.orderId, shipment.sellerId)
        await deps.shipments.update(shipment.id, {
          status: 'FAILED',
          lastError: plan.reason.slice(0, 500),
          lastErrorCode: 'CANCELLED_BY_PROVIDER',
        })
        await advanceItems(shipment, items, 'PICKUP_FAILED', plan.reason)
        await deps.alertAdmins(shipment, `Terminal cancelled this shipment: ${plan.reason}`, { event: payload.event })
        return { status: 'PROCESSED', outcome: 'CANCELLED_BY_PROVIDER' }
      }

      case 'ADVANCE': {
        const items = await deps.shipments.listItems(shipment.orderId, shipment.sellerId)
        const { moved, skipped } = await advanceItems(shipment, items, plan.target, plan.note)

        if (plan.target === 'DELIVERED') {
          const proof = payload.data['extras']?.['proof_of_delivery']?.['url']
          await deps.shipments.update(shipment.id, {
            deliveredAt: parseDate(payload.data['delivery_date']) ?? parseDate(payload.data['updated_at']) ?? new Date(),
            ...(typeof proof === 'string' ? { proofOfDeliveryUrl: proof } : {}),
          })
        }
        if (plan.target === 'DELIVERY_FAILED') {
          await deps.alertAdmins(shipment, `The shipment was returned: ${plan.note}`, { event: payload.event })
        }

        const outcome = `${plan.target}:moved=${moved},skipped=${skipped}`
        return { status: moved > 0 ? 'PROCESSED' : 'IGNORED', outcome }
      }
    }
  }

  return {
    async receive(rawBody: Buffer, signature: unknown): Promise<ReceiveResult> {
      if (!verifyTerminalSignature(rawBody, signature, deps.secret)) return 'INVALID_SIGNATURE'

      const payload = parseWebhookPayload(rawBody)
      if (!payload) return 'MALFORMED'

      const stored = await deps.events.insertIfNew({
        dedupeKey: dedupeKeyFor(payload, rawBody),
        event: payload.event,
        shipmentRef: shipmentRefOf(payload),
        payload,
      })

      if (!stored.duplicate || stored.status === 'RECEIVED' || stored.status === 'FAILED') {
        await deps.enqueue(stored.id)
      }
      return 'ACCEPTED'
    },

    async process(eventId: string, attempt: number): Promise<{ status: string; outcome: string }> {
      const stored = await deps.events.findById(eventId)
      if (!stored) return { status: 'IGNORED', outcome: 'EVENT_NOT_FOUND' }
      if (stored.status === 'PROCESSED' || stored.status === 'IGNORED') {
        return { status: stored.status, outcome: 'ALREADY_SETTLED' }
      }

      const ref = stored.shipmentRef
      let release: (() => Promise<void>) | null = null

      try {
        if (!ref) {
          await deps.events.markSettled(stored.id, 'IGNORED', 'NO_SHIPMENT_REFERENCE')
          return { status: 'IGNORED', outcome: 'NO_SHIPMENT_REFERENCE' }
        }

        release = await deps.lockShipment(ref)
        if (!release) throw new ShipmentBusyError(ref)

        const shipment = await deps.shipments.findByTerminalShipmentId(ref)
        if (!shipment) {
          const returned = await deps.returns.findByTerminalShipmentId(ref)
          if (returned) {
            const outcome = await deps.returns.handle(returned, planWebhookEvent(stored.payload), stored.payload)
            await deps.events.markSettled(stored.id, outcome.status, `RETURN:${outcome.outcome}`)
            return outcome
          }
          await deps.events.markSettled(stored.id, 'IGNORED', 'UNKNOWN_SHIPMENT')
          return { status: 'IGNORED', outcome: 'UNKNOWN_SHIPMENT' }
        }

        const reconciled = await reconcileBooked(shipment, stored.payload)
        const result = await apply(planWebhookEvent(stored.payload), reconciled, stored.payload)
        await deps.events.markSettled(stored.id, result.status, result.outcome)
        return result
      } catch (error) {
        await deps.events
          .markFailed(stored.id, attempt, error instanceof Error ? error.message : String(error))
          .catch(() => undefined)
        throw error
      } finally {
        if (release) await release().catch(() => undefined)
      }
    },
  }
}
