import { AppError, ValidationError } from '@/common/errors'
import { SHIPPING_ORDER_CURRENCIES, SHIPPING_TIERS, type ShippingTier } from '../shipping.constants'
import type { StoredQuote } from '../services/shipping-quote.service'

export interface PhysicalCheckoutItem {
  sellerId: string
  artworkId: string
  quantity: number
  lineTotal: number
}

export interface ShippingSelection {
  seller_id: string
  tier: ShippingTier
}

export interface CheckoutDestination {
  countryCode: string
  state: string
  city: string
  postalCode?: string
}

export interface ShipmentPayload {
  seller_id: string
  quote_id: string
  tier: ShippingTier
  carrier_name: string
  carrier_slug: string
  currency: string
  rate_amount: number
  insurance_fee: number
  shipping_total: number
  delivery_eta_days: number
  declared_value: number
  insured: boolean
  parcel: StoredQuote['groups'][number]['parcel']
  origin: StoredQuote['groups'][number]['origin']
  destination: CheckoutDestination
}

const round2 = (value: number) => Math.round(value * 100) / 100
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

function quantitiesByArtwork(items: ReadonlyArray<{ artworkId: string; quantity: number }>): Map<string, number> {
  const totals = new Map<string, number>()
  for (const item of items) totals.set(item.artworkId, (totals.get(item.artworkId) ?? 0) + item.quantity)
  return totals
}

function quoteMismatch(): AppError {
  return new AppError('Your cart or address changed since shipping was quoted. Please review shipping again.', 409, 'QUOTE_MISMATCH')
}

export function resolveShippingSelection(args: {
  quoteId: string
  quote: StoredQuote
  destination: CheckoutDestination
  items: readonly PhysicalCheckoutItem[]
  selections: readonly ShippingSelection[]
  orderCurrency: string
}): { shippingTotal: number; shipments: ShipmentPayload[] } {
  const { quote, destination, items, selections } = args

  if (!SHIPPING_ORDER_CURRENCIES.includes(args.orderCurrency)) {
    throw new AppError('Shipping can only be charged on orders priced in USD or USDT', 422, 'SHIPPING_CURRENCY_MISMATCH')
  }

  if (
    !same(quote.destination.countryCode, destination.countryCode) ||
    !same(quote.destination.state, destination.state) ||
    !same(quote.destination.city, destination.city)
  ) {
    throw quoteMismatch()
  }

  const itemsBySeller = new Map<string, PhysicalCheckoutItem[]>()
  for (const item of items) itemsBySeller.set(item.sellerId, [...(itemsBySeller.get(item.sellerId) ?? []), item])

  const groupsBySeller = new Map(quote.groups.map((group) => [group.seller_id, group]))
  if ([...itemsBySeller.keys()].some((id) => !groupsBySeller.has(id))) {
    throw new AppError(
      'Shipping could not be quoted for every seller in your cart. Refresh the shipping options and try again.',
      409,
      'QUOTE_INCOMPLETE',
    )
  }
  if (groupsBySeller.size !== itemsBySeller.size) throw quoteMismatch()

  for (const [sellerId, sellerItems] of itemsBySeller) {
    const group = groupsBySeller.get(sellerId)
    if (!group) throw quoteMismatch()

    const cartQuantities = quantitiesByArtwork(sellerItems)
    const quotedQuantities = quantitiesByArtwork(
      group.items.map((item) => ({ artworkId: item.artwork_id, quantity: item.quantity })),
    )
    const sameItems =
      cartQuantities.size === quotedQuantities.size &&
      [...cartQuantities].every(([artworkId, quantity]) => quotedQuantities.get(artworkId) === quantity)
    const declared = round2(sellerItems.reduce((sum, item) => sum + item.lineTotal, 0))

    if (!sameItems || Math.abs(declared - group.declared_value) > 0.01) throw quoteMismatch()
  }

  const chosen = new Map<string, ShippingTier>()
  for (const selection of selections) {
    if (!SHIPPING_TIERS.includes(selection.tier) || !groupsBySeller.has(selection.seller_id)) {
      throw new ValidationError('Validation failed', { shipping_selections: 'Unknown seller or shipping tier' })
    }
    if (chosen.has(selection.seller_id)) {
      throw new ValidationError('Validation failed', { shipping_selections: 'Each seller can only be selected once' })
    }
    chosen.set(selection.seller_id, selection.tier)
  }

  if (chosen.size !== groupsBySeller.size) {
    throw new AppError('Choose a shipping option for every seller', 422, 'SHIPPING_SELECTION_REQUIRED')
  }

  let shippingTotal = 0
  const shipments: ShipmentPayload[] = []

  for (const [sellerId, tier] of chosen) {
    const group = groupsBySeller.get(sellerId)
    const option = group?.options.find((candidate) => candidate.tier === tier)
    if (!group || !option) {
      throw new AppError('That shipping option is no longer available', 422, 'INVALID_SHIPPING_TIER')
    }

    shippingTotal += option.total
    shipments.push({
      seller_id: sellerId,
      quote_id: args.quoteId,
      tier,
      carrier_name: option.carrier_name,
      carrier_slug: option.carrier_slug,
      currency: option.currency,
      rate_amount: option.amount,
      insurance_fee: option.insurance_fee,
      shipping_total: option.total,
      delivery_eta_days: option.delivery_eta_days,
      declared_value: group.declared_value,
      insured: group.insured,
      parcel: group.parcel,
      origin: group.origin,
      destination,
    })
  }

  return { shippingTotal: round2(shippingTotal), shipments }
}
