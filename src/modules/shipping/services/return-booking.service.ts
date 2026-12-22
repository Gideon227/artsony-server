import { AppError } from '@/common/errors'
import type { ShippingAddressSnapshot } from '@/common/types/commerce.types'
import type { SellerRegistration } from '@/common/types/seller.types'
import type { TerminalClient, TerminalRate } from '../clients/terminal.client'
import { classifyTerminalRejection, splitName } from '../lib/booking-rules'
import { buildParcel, type BuiltParcel } from '../lib/parcel-builder'
import type { ReturnPatch, ReturnRecord, ReturnStatus } from '../repositories/order-return.repository'
import type { TerminalRefs } from '../repositories/order-shipment.repository'
import type { ResolvedLocation } from './terminal-locations.service'

export interface ReturnBookingContext {
  buyerEmail: string | null
  shippingAddress: ShippingAddressSnapshot
  artworkId: string
  quantity: number
  originalParcel: BuiltParcel | null
  orderNumber: string | null
}

export type ReturnBookingOutcome =
  | { status: 'BOOKED'; trackingNumber: string | null }
  | { status: 'SKIPPED'; reason: 'NOT_CLAIMABLE' }
  | { status: 'NEEDS_ATTENTION'; code: string }
  | { status: 'RETRY'; message: string }

export interface ReturnBookingDeps {
  returns: {
    claim(id: string): Promise<ReturnRecord | undefined>
    findById(id: string): Promise<ReturnRecord | undefined>
    update(id: string, patch: ReturnPatch): Promise<void>
  }
  loadContext(record: ReturnRecord): Promise<ReturnBookingContext>
  loadSeller(sellerId: string): Promise<SellerRegistration | undefined>
  packaging: { ensure(parcel: BuiltParcel): Promise<string> }
  locations: { resolve(input: { country: string; state: string; city: string }): Promise<ResolvedLocation> }
  terminal: Pick<
    TerminalClient,
    'createAddress' | 'createParcel' | 'createShipment' | 'getRatesForShipment' | 'arrangePickup' | 'getShipment' | 'getWalletBalance'
  >
  notifier: {
    booked(record: ReturnRecord, trackingNumber: string | null, trackingUrl: string | null): Promise<void>
    needsAttention(record: ReturnRecord, code: string, message: string): Promise<void>
  }
}

class ReturnBlocked extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const TRANSIENT_CODES = new Set(['TERMINAL_UNAVAILABLE', 'TERMINAL_TIMEOUT', 'TERMINAL_UNREACHABLE'])
const FATAL_CODES = new Set(['SHIPPING_NOT_CONFIGURED', 'TERMINAL_AUTH_FAILED'])
const CLAIMABLE_FOLLOW_UP: ReturnStatus = 'APPROVED'
const trimmed = (value: string | null | undefined) => value?.trim() ?? ''

export function cheapestPickupRate(rates: readonly TerminalRate[], currency: string): TerminalRate | null {
  const usable = rates.filter(
    (rate) =>
      rate.currency === currency &&
      Number.isFinite(rate.amount) &&
      rate.amount > 0 &&
      !!(rate.rate_id ?? rate.id) &&
      rate.dropoff_required !== true,
  )
  if (usable.length === 0) return null
  return [...usable].sort((a, b) => a.amount - b.amount || (a.delivery_eta ?? 0) - (b.delivery_eta ?? 0))[0] as TerminalRate
}

export function createReturnBookingService(deps: ReturnBookingDeps) {
  async function ensureAddress(
    refs: TerminalRefs,
    key: 'fromAddressId' | 'toAddressId',
    record: ReturnRecord,
    create: () => Promise<{ address_id: string }>,
  ): Promise<string> {
    const existing = refs[key]
    if (existing) return existing
    const created = await create()
    refs[key] = created.address_id
    await deps.returns.update(record.id, { terminalRefs: { ...refs } })
    return created.address_id
  }

  async function blockedBy(record: ReturnRecord, blocked: ReturnBlocked): Promise<ReturnBookingOutcome> {
    await deps.returns.update(record.id, {
      status: 'BOOKING_FAILED',
      lastError: blocked.message.slice(0, 500),
      lastErrorCode: blocked.code,
    })
    await deps.notifier.needsAttention(record, blocked.code, blocked.message).catch(() => undefined)
    return { status: 'NEEDS_ATTENTION', code: blocked.code }
  }

  async function finish(
    record: ReturnRecord,
    shipment: { extras?: { tracking_number?: string; tracking_url?: string; carrier_tracking_url?: string; shipping_label_url?: string } },
    rateId: string,
    cost: number,
  ): Promise<ReturnBookingOutcome> {
    const trackingNumber = shipment.extras?.tracking_number ?? null
    const trackingUrl = shipment.extras?.tracking_url ?? shipment.extras?.carrier_tracking_url ?? null

    await deps.returns.update(record.id, {
      status: 'BOOKED',
      terminalRateId: rateId,
      returnShippingCost: cost,
      trackingNumber,
      trackingUrl,
      labelUrl: shipment.extras?.shipping_label_url ?? null,
      lastError: null,
      lastErrorCode: null,
    })
    await deps.notifier.booked(record, trackingNumber, trackingUrl).catch(() => undefined)
    return { status: 'BOOKED', trackingNumber }
  }

  async function run(record: ReturnRecord): Promise<ReturnBookingOutcome> {
    const [context, seller] = await Promise.all([deps.loadContext(record), deps.loadSeller(record.sellerId)])

    if (
      !seller ||
      !trimmed(seller.address) ||
      !trimmed(seller.city) ||
      !trimmed(seller.phone_number) ||
      !trimmed(seller.state) ||
      !trimmed(seller.country)
    ) {
      throw new ReturnBlocked('SELLER_ADDRESS_INCOMPLETE', 'The seller has no complete address to return the item to')
    }
    if (!context.originalParcel?.lines) {
      throw new ReturnBlocked('PARCEL_UNAVAILABLE', 'The original parcel details are not available to size the return')
    }

    const lines = context.originalParcel.lines
      .filter((line) => line.artworkId === context.artworkId)
      .map((line) => ({ ...line, quantity: context.quantity }))
    if (lines.length === 0) {
      throw new ReturnBlocked('PARCEL_UNAVAILABLE', 'The returned item was not found in the original parcel')
    }
    const parcel = buildParcel(lines, record.currency)

    const buyer = context.shippingAddress
    const [origin, destination] = await Promise.all([
      deps.locations.resolve({ country: buyer.country_code, state: buyer.state, city: buyer.city }),
      deps.locations.resolve({ country: seller.country, state: seller.state, city: seller.city as string }),
    ])

    const refs: TerminalRefs = { ...record.terminalRefs }
    const buyerZip = trimmed(buyer.postal_code)
    const sellerZip = trimmed(seller.postal_code)

    const fromId = await ensureAddress(refs, 'fromAddressId', record, () =>
      deps.terminal.createAddress({
        ...splitName(buyer.full_name),
        ...(context.buyerEmail ? { email: context.buyerEmail } : {}),
        phone: buyer.phone,
        line1: buyer.address_line_1,
        ...(buyer.address_line_2 ? { line2: buyer.address_line_2 } : {}),
        city: origin.city,
        state: origin.state,
        country: buyer.country_code.toUpperCase(),
        ...(buyerZip ? { zip: buyerZip } : {}),
        is_residential: true,
      }),
    )
    const toId = await ensureAddress(refs, 'toAddressId', record, () =>
      deps.terminal.createAddress({
        ...splitName(seller.full_name),
        email: seller.email,
        phone: seller.phone_number,
        line1: seller.address,
        city: destination.city,
        state: destination.state,
        country: seller.country.toUpperCase(),
        ...(sellerZip ? { zip: sellerZip } : {}),
      }),
    )

    if (!refs.parcelId) {
      const packaging = await deps.packaging.ensure(parcel)
      const created = await deps.terminal.createParcel({
        packaging,
        description: 'Returned artwork',
        weight_unit: 'kg',
        items: parcel.items,
      })
      refs.parcelId = created.parcel_id
      await deps.returns.update(record.id, { terminalRefs: { ...refs } })
    }

    let terminalShipmentId = record.terminalShipmentId
    if (!terminalShipmentId) {
      const created = await deps.terminal.createShipment({ address_from: fromId, address_to: toId, parcel: refs.parcelId as string })
      terminalShipmentId = created.shipment_id
      await deps.returns.update(record.id, { terminalShipmentId })
    }

    if (record.terminalRateId) {
      const existing = await deps.terminal.getShipment(terminalShipmentId)
      if (existing.extras?.tracking_number || (existing.status && existing.status !== 'draft')) {
        return finish(record, existing, record.terminalRateId, record.returnShippingCost ?? 0)
      }
    }

    const rate = cheapestPickupRate(await deps.terminal.getRatesForShipment(terminalShipmentId, record.currency), record.currency)
    if (!rate) throw new ReturnBlocked('NO_RATES_AVAILABLE', 'No carrier offers a pickup for this return route')

    const wallet = await deps.terminal.getWalletBalance().catch(() => null)
    if (wallet && wallet.currency === rate.currency && wallet.amount < rate.amount) {
      throw new ReturnBlocked('INSUFFICIENT_WALLET_BALANCE', `Terminal wallet holds ${wallet.amount} ${wallet.currency}; this return needs ${rate.amount}`)
    }

    const rateId = (rate.rate_id ?? rate.id) as string
    await deps.returns.update(record.id, {
      terminalRateId: rateId,
      carrierName: rate.carrier_name,
      carrierSlug: rate.carrier_slug,
      returnShippingCost: rate.amount,
      lastErrorCode: 'PICKUP_REQUESTED',
    })

    const booked = await deps.terminal.arrangePickup({ rate_id: rateId, shipment_id: terminalShipmentId })
    return finish(record, booked, rateId, rate.amount)
  }

  async function handleError(record: ReturnRecord, error: unknown): Promise<ReturnBookingOutcome> {
    if (error instanceof ReturnBlocked) return blockedBy(record, error)

    if (error instanceof AppError) {
      if (FATAL_CODES.has(error.code) || error.code === 'TERMINAL_INSUFFICIENT_BALANCE') {
        return blockedBy(record, new ReturnBlocked(error.code, error.message))
      }
      if (error.code === 'TERMINAL_REJECTED') {
        const kind = classifyTerminalRejection(error.message)
        const code = kind === 'NEEDS_ADDRESS_FIX' ? 'ADDRESS_REJECTED' : kind === 'AWAITING_FUNDING' ? 'INSUFFICIENT_WALLET_BALANCE' : 'TERMINAL_REJECTED'
        return blockedBy(record, new ReturnBlocked(code, error.message))
      }
      if (TRANSIENT_CODES.has(error.code)) {
        await deps.returns.update(record.id, { status: CLAIMABLE_FOLLOW_UP, lastError: error.message, lastErrorCode: error.code })
        return { status: 'RETRY', message: error.message }
      }
    }

    const message = error instanceof Error ? error.message : String(error)
    await deps.returns
      .update(record.id, { status: CLAIMABLE_FOLLOW_UP, lastError: message.slice(0, 500), lastErrorCode: 'UNEXPECTED_ERROR' })
      .catch(() => undefined)
    return { status: 'RETRY', message }
  }

  return {
    async book(returnId: string): Promise<ReturnBookingOutcome> {
      const claimed = await deps.returns.claim(returnId)
      if (!claimed) return { status: 'SKIPPED', reason: 'NOT_CLAIMABLE' }
      try {
        return await run(claimed)
      } catch (error) {
        return handleError(claimed, error)
      }
    },

    async giveUp(returnId: string, message: string): Promise<void> {
      const record = await deps.returns.findById(returnId)
      if (!record || !['APPROVED', 'BOOKING'].includes(record.status)) return
      await blockedBy(record, new ReturnBlocked('RETRIES_EXHAUSTED', message))
    },
  }
}
