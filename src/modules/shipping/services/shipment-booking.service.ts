import { AppError } from '@/common/errors'
import { BUYER_ARTIST_CANCELLABLE_STATES, type ShippingAddressSnapshot, type TimelineStatus } from '@/common/types/commerce.types'
import type { SellerRegistration } from '@/common/types/seller.types'
import type { TerminalClient, TerminalShipmentRecord } from '../clients/terminal.client'
import {
  classifyTerminalRejection,
  pickBookedRate,
  priceDriftAllowed,
  splitName,
  type BookingFailureKind,
} from '../lib/booking-rules'
import { buildParcel, type BuiltParcel } from '../lib/parcel-builder'
import type { ShipmentItemRow, ShipmentPatch, ShipmentRecord, TerminalRefs } from '../repositories/order-shipment.repository'
import type { ResolvedLocation } from './terminal-locations.service'

export interface BookingContext {
  buyerId: string
  buyerEmail: string | null
  shippingAddress: ShippingAddressSnapshot
  orderNumber: string | null
}

export interface BookedDetails {
  trackingNumber: string | null
  trackingUrl: string | null
  labelUrl: string | null
  carrierName: string
  tier: ShipmentRecord['tier']
  estimatedDeliveryDays: number
  pickupAddress: string
}

export type BookingOutcome =
  | { status: 'BOOKED'; trackingNumber: string | null }
  | { status: 'SKIPPED'; reason: 'NOT_CLAIMABLE' | 'NO_ACTIVE_ITEMS' | 'MANUALLY_ACTIVATED' }
  | { status: 'NOT_READY' }
  | { status: 'NEEDS_ATTENTION'; kind: BookingFailureKind; code: string }
  | { status: 'RETRY'; message: string }

export interface BookingDeps {
  shipments: {
    claim(id: string): Promise<ShipmentRecord | undefined>
    findById(id: string): Promise<ShipmentRecord | undefined>
    update(id: string, patch: ShipmentPatch): Promise<void>
    listItems(orderId: string, sellerId: string): Promise<ShipmentItemRow[]>
  }
  loadContext(orderId: string): Promise<BookingContext>
  loadSeller(sellerId: string): Promise<SellerRegistration | undefined>
  packaging: { ensure(parcel: BuiltParcel): Promise<string> }
  locations: { resolve(input: { country: string; state: string; city: string }): Promise<ResolvedLocation> }
  terminal: Pick<
    TerminalClient,
    'createAddress' | 'createParcel' | 'createShipment' | 'getRatesForShipment' | 'arrangePickup' | 'getShipment' | 'getWalletBalance'
  >
  fulfilment: { markBooked(items: ShipmentItemRow[], shipment: ShipmentRecord, details: BookedDetails): Promise<void> }
  notifier: {
    booked(shipment: ShipmentRecord, context: BookingContext, details: BookedDetails): Promise<void>
    needsAttention(shipment: ShipmentRecord, kind: BookingFailureKind, code: string, message: string): Promise<void>
  }
}

class BookingBlocked extends Error {
  constructor(
    public readonly kind: BookingFailureKind,
    public readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const TRANSIENT_CODES = new Set(['TERMINAL_UNAVAILABLE', 'TERMINAL_TIMEOUT', 'TERMINAL_UNREACHABLE'])
const FATAL_CODES = new Set(['SHIPPING_NOT_CONFIGURED', 'TERMINAL_AUTH_FAILED'])
const INACTIVE_STATES: ReadonlySet<TimelineStatus> = new Set(['ORDER_FAILED_TO_CONFIRM'])
const POST_BOOKING_SYNC_FAILED = 'POST_BOOKING_SYNC_FAILED'

const trimmed = (value: string | null | undefined) => value?.trim() ?? ''

function sellerAddressText(seller: SellerRegistration): string {
  return [seller.address, seller.city, seller.state, seller.country, seller.postal_code]
    .map(trimmed)
    .filter(Boolean)
    .join(', ')
}

export function createShipmentBookingService(deps: BookingDeps) {
  async function blockedBy(shipment: ShipmentRecord, blocked: BookingBlocked): Promise<BookingOutcome> {
    await deps.shipments.update(shipment.id, {
      status: blocked.kind,
      lastError: blocked.message.slice(0, 500),
      lastErrorCode: blocked.code,
    })
    await deps.notifier.needsAttention(shipment, blocked.kind, blocked.code, blocked.message).catch(() => undefined)
    return { status: 'NEEDS_ATTENTION', kind: blocked.kind, code: blocked.code }
  }

  function parcelFor(shipment: ShipmentRecord, confirmed: ShipmentItemRow[]): BuiltParcel {
    const stored = shipment.parcel as BuiltParcel
    const quantities = new Map<string, number>()
    for (const item of confirmed) quantities.set(item.artworkId, (quantities.get(item.artworkId) ?? 0) + item.quantity)

    const lines = stored.lines
    if (!lines) return stored

    const unchanged =
      lines.length === quantities.size &&
      lines.every((line) => quantities.get(line.artworkId) === line.quantity)
    if (unchanged) return stored

    const remaining = lines
      .filter((line) => quantities.has(line.artworkId))
      .map((line) => ({ ...line, quantity: quantities.get(line.artworkId) as number }))
    if (remaining.length === 0) {
      throw new BookingBlocked('FAILED', 'PARCEL_REBUILD_UNAVAILABLE', 'No quoted items remain to ship')
    }
    return buildParcel(remaining, shipment.currency)
  }

  async function ensureAddress(
    refs: TerminalRefs,
    key: 'fromAddressId' | 'toAddressId',
    shipment: ShipmentRecord,
    create: () => Promise<{ address_id: string }>,
  ): Promise<string> {
    const existing = refs[key]
    if (existing) return existing
    const created = await create()
    refs[key] = created.address_id
    await deps.shipments.update(shipment.id, { terminalRefs: { ...refs } })
    return created.address_id
  }

  function extractDetails(
    record: TerminalShipmentRecord,
    shipment: ShipmentRecord,
    pickupAddress: string,
  ): BookedDetails {
    return {
      trackingNumber: record.extras?.tracking_number ?? null,
      trackingUrl: record.extras?.tracking_url ?? record.extras?.carrier_tracking_url ?? null,
      labelUrl: record.extras?.shipping_label_url ?? null,
      carrierName: shipment.carrierName,
      tier: shipment.tier,
      estimatedDeliveryDays: shipment.deliveryEtaDays,
      pickupAddress,
    }
  }

  async function finish(
    shipment: ShipmentRecord,
    confirmed: ShipmentItemRow[],
    context: BookingContext,
    record: TerminalShipmentRecord,
    rateId: string,
    bookedAmount: number,
    pickupAddress: string,
  ): Promise<BookingOutcome> {
    const details = extractDetails(record, shipment, pickupAddress)

    await deps.shipments.update(shipment.id, {
      status: 'BOOKED',
      terminalRateId: rateId,
      trackingNumber: details.trackingNumber,
      trackingUrl: details.trackingUrl,
      labelUrl: details.labelUrl,
      bookedAmount,
      bookedAt: new Date(),
      lastError: null,
      lastErrorCode: null,
    })

    try {
      await deps.fulfilment.markBooked(confirmed, shipment, details)
    } catch (error) {
      const message = `Booked, but syncing the order failed: ${error instanceof Error ? error.message : String(error)}`
      await deps.shipments
        .update(shipment.id, { status: 'FAILED', lastError: message.slice(0, 500), lastErrorCode: POST_BOOKING_SYNC_FAILED })
        .catch(() => undefined)
      await deps.notifier.needsAttention(shipment, 'FAILED', POST_BOOKING_SYNC_FAILED, message).catch(() => undefined)
      return { status: 'NEEDS_ATTENTION', kind: 'FAILED', code: POST_BOOKING_SYNC_FAILED }
    }

    await deps.notifier.booked(shipment, context, details).catch(() => undefined)
    return { status: 'BOOKED', trackingNumber: details.trackingNumber }
  }

  async function run(shipment: ShipmentRecord): Promise<BookingOutcome> {
    const items = await deps.shipments.listItems(shipment.orderId, shipment.sellerId)

    const waiting = items.filter((item) => BUYER_ARTIST_CANCELLABLE_STATES.has(item.timelineStatus as TimelineStatus))
    if (waiting.length > 0) {
      await deps.shipments.update(shipment.id, { status: 'PENDING_BOOKING' })
      return { status: 'NOT_READY' }
    }

    const resuming = shipment.lastErrorCode === POST_BOOKING_SYNC_FAILED
    const isConfirmed = (item: ShipmentItemRow) =>
      item.timelineStatus === 'AWAITING_PICKUP' || (resuming && item.timelineStatus === 'AWAITING_PICKUP_ACTIVE')
    const confirmed = items.filter(isConfirmed)
    const handledElsewhere = items.some(
      (item) => !isConfirmed(item) && !INACTIVE_STATES.has(item.timelineStatus as TimelineStatus),
    )
    if (handledElsewhere) {
      await deps.shipments.update(shipment.id, {
        status: 'FAILED',
        lastError: 'An item in this shipment was activated manually, so Terminal booking was skipped',
        lastErrorCode: 'MANUALLY_ACTIVATED',
      })
      return { status: 'SKIPPED', reason: 'MANUALLY_ACTIVATED' }
    }
    if (confirmed.length === 0) {
      await deps.shipments.update(shipment.id, { status: 'CANCELLED' })
      return { status: 'SKIPPED', reason: 'NO_ACTIVE_ITEMS' }
    }

    const [context, seller] = await Promise.all([deps.loadContext(shipment.orderId), deps.loadSeller(shipment.sellerId)])
    if (
      !seller ||
      seller.status !== 'APPROVED' ||
      !trimmed(seller.address) ||
      !trimmed(seller.city) ||
      !trimmed(seller.phone_number)
    ) {
      throw new BookingBlocked('FAILED', 'SELLER_ADDRESS_INCOMPLETE', 'The seller has no complete pickup address on file')
    }

    const parcel = parcelFor(shipment, confirmed)
    const buyer = context.shippingAddress
    const [origin, destination] = await Promise.all([
      deps.locations.resolve({ country: seller.country, state: seller.state, city: seller.city as string }),
      deps.locations.resolve({ country: buyer.country_code, state: buyer.state, city: buyer.city }),
    ])

    const refs: TerminalRefs = { ...shipment.terminalRefs }
    const sellerName = splitName(seller.full_name)
    const buyerName = splitName(buyer.full_name)
    const sellerZip = trimmed(seller.postal_code)
    const buyerZip = trimmed(buyer.postal_code)

    const fromId = await ensureAddress(refs, 'fromAddressId', shipment, () =>
      deps.terminal.createAddress({
        ...sellerName,
        email: seller.email,
        phone: seller.phone_number,
        line1: seller.address,
        city: origin.city,
        state: origin.state,
        country: seller.country.toUpperCase(),
        ...(sellerZip ? { zip: sellerZip } : {}),
      }),
    )
    const toId = await ensureAddress(refs, 'toAddressId', shipment, () =>
      deps.terminal.createAddress({
        ...buyerName,
        ...(context.buyerEmail ? { email: context.buyerEmail } : {}),
        phone: buyer.phone,
        line1: buyer.address_line_1,
        ...(buyer.address_line_2 ? { line2: buyer.address_line_2 } : {}),
        city: destination.city,
        state: destination.state,
        country: buyer.country_code.toUpperCase(),
        ...(buyerZip ? { zip: buyerZip } : {}),
        is_residential: true,
      }),
    )

    if (!refs.parcelId) {
      const packaging = await deps.packaging.ensure(parcel)
      const created = await deps.terminal.createParcel({
        packaging,
        description: 'Original artwork',
        weight_unit: 'kg',
        items: parcel.items,
      })
      refs.parcelId = created.parcel_id
      await deps.shipments.update(shipment.id, { terminalRefs: { ...refs } })
    }

    let terminalShipmentId = shipment.terminalShipmentId
    if (!terminalShipmentId) {
      const created = await deps.terminal.createShipment({
        address_from: fromId,
        address_to: toId,
        parcel: refs.parcelId as string,
      })
      terminalShipmentId = created.shipment_id
      await deps.shipments.update(shipment.id, { terminalShipmentId })
    }

    const pickupAddress = sellerAddressText(seller)

    if (shipment.terminalRateId) {
      const existing = await deps.terminal.getShipment(terminalShipmentId)
      if (existing.extras?.tracking_number || (existing.status && existing.status !== 'draft')) {
        return finish(shipment, confirmed, context, existing, shipment.terminalRateId, shipment.bookedAmount ?? shipment.rateAmount, pickupAddress)
      }
    }

    const rates = await deps.terminal.getRatesForShipment(terminalShipmentId, shipment.currency)
    const rate = pickBookedRate(rates, {
      carrierSlug: shipment.carrierSlug,
      carrierName: shipment.carrierName,
      quotedAmount: shipment.rateAmount,
      currency: shipment.currency,
    })
    if (!rate) {
      throw new BookingBlocked('FAILED', 'CARRIER_UNAVAILABLE', `${shipment.carrierName} no longer offers this route`)
    }
    if (!priceDriftAllowed(shipment.rateAmount, rate.amount)) {
      throw new BookingBlocked(
        'FAILED',
        'PRICE_DRIFT_EXCEEDED',
        `Rate rose from ${shipment.rateAmount} to ${rate.amount} ${shipment.currency}`,
      )
    }

    const wallet = await deps.terminal.getWalletBalance().catch(() => null)
    if (wallet && wallet.currency === rate.currency && wallet.amount < rate.amount) {
      throw new BookingBlocked(
        'AWAITING_FUNDING',
        'INSUFFICIENT_WALLET_BALANCE',
        `Terminal wallet holds ${wallet.amount} ${wallet.currency}; this booking needs ${rate.amount}`,
      )
    }

    const rateId = (rate.rate_id ?? rate.id) as string
    await deps.shipments.update(shipment.id, { terminalRateId: rateId, lastErrorCode: 'PICKUP_REQUESTED' })

    const record = await deps.terminal.arrangePickup({
      rate_id: rateId,
      shipment_id: terminalShipmentId,
      ...(shipment.insured && !rate.includes_insurance ? { purchase_insurance: true } : {}),
    })

    return finish(shipment, confirmed, context, record, rateId, rate.amount, pickupAddress)
  }

  async function handleError(shipment: ShipmentRecord, error: unknown): Promise<BookingOutcome> {
    if (error instanceof BookingBlocked) return blockedBy(shipment, error)

    if (error instanceof AppError) {
      if (FATAL_CODES.has(error.code)) {
        return blockedBy(shipment, new BookingBlocked('FAILED', error.code, error.message))
      }
      if (error.code === 'TERMINAL_INSUFFICIENT_BALANCE') {
        return blockedBy(shipment, new BookingBlocked('AWAITING_FUNDING', error.code, error.message))
      }
      if (error.code === 'TERMINAL_REJECTED') {
        return blockedBy(
          shipment,
          new BookingBlocked(classifyTerminalRejection(error.message), error.code, error.message),
        )
      }
      if (TRANSIENT_CODES.has(error.code)) {
        await deps.shipments.update(shipment.id, {
          status: 'PENDING_BOOKING',
          lastError: error.message,
          lastErrorCode: error.code,
        })
        return { status: 'RETRY', message: error.message }
      }
    }

    const message = error instanceof Error ? error.message : String(error)
    await deps.shipments
      .update(shipment.id, { status: 'PENDING_BOOKING', lastError: message.slice(0, 500), lastErrorCode: 'UNEXPECTED_ERROR' })
      .catch(() => undefined)
    return { status: 'RETRY', message }
  }

  return {
    async book(shipmentId: string): Promise<BookingOutcome> {
      const claimed = await deps.shipments.claim(shipmentId)
      if (!claimed) return { status: 'SKIPPED', reason: 'NOT_CLAIMABLE' }

      try {
        return await run(claimed)
      } catch (error) {
        return handleError(claimed, error)
      }
    },

    async giveUp(shipmentId: string, message: string): Promise<void> {
      const shipment = await deps.shipments.findById(shipmentId)
      if (!shipment || shipment.status === 'BOOKED' || shipment.status === 'CANCELLED') return
      await blockedBy(shipment, new BookingBlocked('FAILED', 'RETRIES_EXHAUSTED', message))
    },
  }
}
