import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { CarrierTarget } from './timeline-path'

export const TERMINAL_WEBHOOK_EVENTS = [
  'shipment.created',
  'shipment.updated',
  'shipment.tracking_updated',
  'shipment.in-transit',
  'shipment.delivered',
  'shipment.cancelled',
  'shipment.returned',
  'shipment.awaiting-clearance',
  'shipment.pending-cancellation',
  'shipment.customs_event',
  'hub_issue.reported',
  'hub_issue.updated',
  'hub_issue.reminder',
  'transaction.failed',
  'reconciliation.flagged',
  'reconciliation.billed',
  'reconciliation.corrected',
] as const

export interface TerminalWebhookPayload {
  event: string
  event_id?: string
  data: Record<string, any>
}

export interface AdjustmentPlan {
  kind: 'RECONCILIATION' | 'HUB_ISSUE'
  reference: string
  amount: number
  currency: string
  details: Record<string, unknown>
}

export interface TrackingChange {
  trackingNumber: string
  trackingUrl: string | null
  labelUrl: string | null
}

export type ShipmentPlan =
  | { kind: 'ADVANCE'; target: CarrierTarget; note: string }
  | { kind: 'CANCELLED'; reason: string }
  | { kind: 'TRACKING_UPDATED'; change: TrackingChange }
  | { kind: 'ALERT'; summary: string }
  | { kind: 'ADJUSTMENT'; adjustment: AdjustmentPlan; summary: string }
  | { kind: 'NONE'; reason: string }

const SIGNATURE_PATTERN = /^[a-f0-9]{128}$/i

export function verifyTerminalSignature(rawBody: unknown, signature: unknown, secret: string): boolean {
  if (!secret || !Buffer.isBuffer(rawBody) || typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
    return false
  }
  const expected = createHmac('sha512', secret).update(rawBody).digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'))
}

export function parseWebhookPayload(rawBody: Buffer): TerminalWebhookPayload | null {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    const { event, event_id, data } = parsed as Record<string, unknown>
    if (typeof event !== 'string' || !data || typeof data !== 'object') return null
    return {
      event,
      ...(typeof event_id === 'string' ? { event_id } : {}),
      data: data as Record<string, any>,
    }
  } catch {
    return null
  }
}

export function dedupeKeyFor(payload: TerminalWebhookPayload, rawBody: Buffer): string {
  if (payload.event_id) return `id:${payload.event_id}`
  return `sha256:${createHash('sha256').update(rawBody).digest('hex')}`
}

export function shipmentRefOf(payload: TerminalWebhookPayload): string | null {
  const ref = payload.data['shipment_id'] ?? payload.data['shipment']
  return typeof ref === 'string' && ref ? ref : null
}

type TrackingEvent = { status?: string; description?: string; location?: string }

function lastEvent(data: Record<string, any>): TrackingEvent | undefined {
  const events = Array.isArray(data['events']) ? (data['events'] as TrackingEvent[]) : []
  return events[events.length - 1]
}

function describe(data: Record<string, any>, fallback: string): string {
  const latest = lastEvent(data)
  const description = latest?.description?.trim()
  if (!description) return fallback
  return latest?.location ? `${description} (${latest.location})` : description
}

const OUT_FOR_DELIVERY = /out\s+for\s+delivery/i

function moneyOf(amount: unknown, currency: unknown): string {
  return typeof amount === 'number' ? `${amount} ${typeof currency === 'string' ? currency : ''}`.trim() : 'an unknown amount'
}

export function planWebhookEvent(payload: TerminalWebhookPayload): ShipmentPlan {
  const { event, data } = payload

  if (event === 'shipment.tracking_updated') {
    const change = data['tracking_change'] as Record<string, any> | undefined
    const trackingNumber = change?.['tracking_number'] ?? data['tracking_number']
    if (typeof trackingNumber !== 'string' || !trackingNumber) {
      return { kind: 'NONE', reason: 'TRACKING_UPDATE_WITHOUT_NUMBER' }
    }
    return {
      kind: 'TRACKING_UPDATED',
      change: {
        trackingNumber,
        trackingUrl: data['extras']?.['tracking_url'] ?? null,
        labelUrl: change?.['shipping_label_url'] ?? data['extras']?.['shipping_label_url'] ?? null,
      },
    }
  }

  if (event === 'shipment.customs_event') {
    return data['status'] === 'detected'
      ? { kind: 'ADVANCE', target: 'DELAYED_DELIVERY', note: 'Held for customs clearance' }
      : { kind: 'NONE', reason: 'CUSTOMS_RESOLVED' }
  }

  if (event === 'shipment.pending-cancellation') {
    return { kind: 'ALERT', summary: 'Terminal reports a cancellation is pending carrier confirmation' }
  }

  if (event.startsWith('hub_issue.')) {
    const issues = data['hub_issues'] as Record<string, any> | null | undefined
    const total = issues?.['action']?.['total']
    const answerBy = issues?.['action']?.['answer_by']
    const asOf = issues?.['as_of']
    const amount = typeof total?.['amount'] === 'number' ? total['amount'] : null
    const currency = typeof total?.['currency'] === 'string' ? total['currency'] : null
    const summary =
      event === 'hub_issue.reported' || event === 'hub_issue.reminder'
        ? `The drop-off hub raised an issue costing ${moneyOf(amount, currency)}${
            typeof answerBy === 'string' ? `; answer by ${answerBy}` : ''
          }`
        : `Hub issue update: ${String(data['change'] ?? 'changed')}`

    if (event === 'hub_issue.reported' && amount !== null && currency && typeof asOf === 'string') {
      return {
        kind: 'ADJUSTMENT',
        summary,
        adjustment: {
          kind: 'HUB_ISSUE',
          reference: `hub:${asOf}`,
          amount,
          currency,
          details: { answer_by: answerBy ?? null, covers: issues?.['action']?.['covers'] ?? [] },
        },
      }
    }
    return { kind: 'ALERT', summary }
  }

  if (event === 'transaction.failed') {
    return { kind: 'ALERT', summary: 'Terminal could not charge the wallet for this shipment' }
  }

  if (event === 'reconciliation.flagged' || event === 'reconciliation.billed') {
    const charge = data['exception_charge']
    const currency = data['currency']
    if (typeof charge === 'number' && typeof currency === 'string') {
      const billed = event === 'reconciliation.billed'
      return {
        kind: 'ADJUSTMENT',
        summary: `Carrier ${billed ? 'billed' : 'flagged'} an extra ${moneyOf(charge, currency)} (declared ${data['declared_weight']} kg, carrier measured ${data['actual_weight']} kg)`,
        adjustment: {
          kind: 'RECONCILIATION',
          reference: `${event}:${String(data['shipment_number'] ?? '')}:${charge}`,
          amount: charge,
          currency,
          details: {
            declared_weight: data['declared_weight'] ?? null,
            actual_weight: data['actual_weight'] ?? null,
            stage: data['reconciliation_stage'] ?? null,
            carrier: data['carrierName'] ?? null,
          },
        },
      }
    }
  }

  if (event === 'reconciliation.corrected') {
    const refunded = data['amount_refunded']
    const currency = data['currency']
    if (typeof refunded === 'number' && typeof currency === 'string') {
      return {
        kind: 'ADJUSTMENT',
        summary: `A carrier charge was corrected (${data['correction_type']}); ${moneyOf(refunded, currency)} returned to the wallet`,
        adjustment: {
          kind: 'RECONCILIATION',
          reference: `${event}:${String(data['reconcilliation_id'] ?? '')}:${String(data['corrected_at'] ?? '')}`,
          amount: -refunded,
          currency,
          details: {
            correction_type: data['correction_type'] ?? null,
            original_charge: data['original_charge'] ?? null,
            corrected_charge: data['corrected_charge'] ?? null,
          },
        },
      }
    }
  }

  if (event.startsWith('reconciliation.')) {
    return { kind: 'ALERT', summary: `Carrier charge adjustment: ${event.replace('reconciliation.', '')}` }
  }

  if (!event.startsWith('shipment.') || event === 'shipment.created') {
    return { kind: 'NONE', reason: 'NOT_ACTIONABLE' }
  }

  const status = data['status']
  const subStatuses: unknown[] = Array.isArray(data['sub_statuses']) ? data['sub_statuses'] : []

  if (status === 'delivered') return { kind: 'ADVANCE', target: 'DELIVERED', note: describe(data, 'Package delivered') }
  if (status === 'returned') {
    return { kind: 'ADVANCE', target: 'DELIVERY_FAILED', note: describe(data, 'Package returned to sender') }
  }
  if (status === 'cancelled') {
    return { kind: 'CANCELLED', reason: String(data['cancellation_reason'] ?? 'Cancelled with the carrier') }
  }
  if (status === 'in-transit') {
    if (subStatuses.includes('awaiting-clearance')) {
      return { kind: 'ADVANCE', target: 'DELAYED_DELIVERY', note: describe(data, 'Held for customs clearance') }
    }
    const latest = lastEvent(data)
    if (latest?.description && OUT_FOR_DELIVERY.test(latest.description)) {
      return { kind: 'ADVANCE', target: 'OUT_FOR_DELIVERY_ACTIVE', note: describe(data, 'Out for delivery') }
    }
    return { kind: 'ADVANCE', target: 'IN_TRANSIT_ACTIVE', note: describe(data, 'Package is in transit') }
  }

  return { kind: 'NONE', reason: 'NO_STATUS_CHANGE' }
}
