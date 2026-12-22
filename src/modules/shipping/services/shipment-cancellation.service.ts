import { AppError } from '@/common/errors'
import type { TerminalClient } from '../clients/terminal.client'
import type { ShipmentItemRow, ShipmentPatch, ShipmentRecord } from '../repositories/order-shipment.repository'

export type CancellationOutcome =
  | { status: 'CANCELLED'; mode: 'NEVER_BOOKED' | 'TERMINAL_CANCELLED' }
  | { status: 'KEPT'; reason: 'NO_SHIPMENT' | 'ALREADY_CANCELLED' | 'ITEMS_REMAIN' }
  | { status: 'NEEDS_ATTENTION'; code: 'CANCEL_REFUSED' }
  | { status: 'RETRY'; message: string }

export interface CancellationDeps {
  shipments: {
    findByOrderAndSeller(orderId: string, sellerId: string): Promise<{ id: string } | undefined>
    findById(id: string): Promise<ShipmentRecord | undefined>
    update(id: string, patch: ShipmentPatch): Promise<void>
    listItems(orderId: string, sellerId: string): Promise<ShipmentItemRow[]>
  }
  terminal: Pick<TerminalClient, 'cancelShipment'>
  requestBooking(shipmentId: string): Promise<void>
  alertAdmins(shipment: ShipmentRecord, body: string, metadata?: Record<string, unknown>): Promise<void>
}

const DROPPED_STATE = 'ORDER_FAILED_TO_CONFIRM'
export const CANCEL_REQUESTED_CODE = 'CANCEL_REQUESTED'
const NEVER_BOOKED: ReadonlySet<string> = new Set(['PENDING_BOOKING', 'NEEDS_ADDRESS_FIX', 'AWAITING_FUNDING', 'FAILED'])
const TRANSIENT_CODES = new Set(['TERMINAL_UNAVAILABLE', 'TERMINAL_TIMEOUT', 'TERMINAL_UNREACHABLE'])
const FATAL_CODES = new Set(['SHIPPING_NOT_CONFIGURED', 'TERMINAL_AUTH_FAILED'])

export function createShipmentCancellationService(deps: CancellationDeps) {
  async function markCancelled(shipment: ShipmentRecord, code: string): Promise<void> {
    await deps.shipments.update(shipment.id, {
      status: 'CANCELLED',
      cancelledAt: new Date(),
      lastError: null,
      lastErrorCode: code,
    })
  }

  async function cancelWithTerminal(shipment: ShipmentRecord): Promise<'DONE' | 'REFUSED'> {
    await deps.shipments.update(shipment.id, { lastErrorCode: CANCEL_REQUESTED_CODE })
    try {
      await deps.terminal.cancelShipment(shipment.terminalShipmentId as string)
      return 'DONE'
    } catch (error) {
      if (error instanceof AppError && (error.code === 'TERMINAL_REJECTED' || error.code === 'TERMINAL_CONFLICT')) {
        return 'REFUSED'
      }
      throw error
    }
  }

  return {
    async cancelIfEmpty(orderId: string, sellerId: string): Promise<CancellationOutcome> {
      const ref = await deps.shipments.findByOrderAndSeller(orderId, sellerId)
      if (!ref) return { status: 'KEPT', reason: 'NO_SHIPMENT' }

      const shipment = await deps.shipments.findById(ref.id)
      if (!shipment) return { status: 'KEPT', reason: 'NO_SHIPMENT' }
      if (shipment.status === 'CANCELLED') return { status: 'KEPT', reason: 'ALREADY_CANCELLED' }

      const items = await deps.shipments.listItems(orderId, sellerId)
      if (items.some((item) => item.timelineStatus !== DROPPED_STATE)) {
        if (shipment.status === 'BOOKED') {
          await deps.alertAdmins(
            shipment,
            'An item was cancelled after the pickup was booked, so the booked parcel still contains it.',
          )
        } else if (shipment.status === 'PENDING_BOOKING') {
          await deps.requestBooking(shipment.id)
        }
        return { status: 'KEPT', reason: 'ITEMS_REMAIN' }
      }

      try {
        if (shipment.status === 'BOOKING') return { status: 'RETRY', message: 'Booking is in progress' }

        if (NEVER_BOOKED.has(shipment.status)) {
          if (shipment.terminalShipmentId && shipment.terminalRateId) await cancelWithTerminal(shipment)
          await markCancelled(shipment, 'ORDER_CANCELLED')
          return { status: 'CANCELLED', mode: 'NEVER_BOOKED' }
        }

        if (!shipment.terminalShipmentId) {
          await markCancelled(shipment, 'ORDER_CANCELLED')
          return { status: 'CANCELLED', mode: 'NEVER_BOOKED' }
        }

        if ((await cancelWithTerminal(shipment)) === 'REFUSED') {
          await deps.shipments.update(shipment.id, {
            lastError: 'Terminal refused to cancel this shipment; the carrier may already have collected it',
            lastErrorCode: 'CANCEL_REFUSED',
          })
          await deps.alertAdmins(shipment, 'Terminal refused to cancel this shipment; the carrier may already have collected it.')
          return { status: 'NEEDS_ATTENTION', code: 'CANCEL_REFUSED' }
        }

        await markCancelled(shipment, 'ORDER_CANCELLED')
        return { status: 'CANCELLED', mode: 'TERMINAL_CANCELLED' }
      } catch (error) {
        if (error instanceof AppError && FATAL_CODES.has(error.code)) throw error
        if (error instanceof AppError && !TRANSIENT_CODES.has(error.code)) throw error
        return { status: 'RETRY', message: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
