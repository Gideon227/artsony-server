import { createHash } from 'node:crypto'
import { AppError, NotFoundError } from '@/common/errors'
import type { Artwork } from '@/common/types/artwork.types'
import type { CartItemWithArtwork } from '@/common/types/commerce.types'
import type { SellerRegistration } from '@/common/types/seller.types'
import type { TerminalQuoteRequest, TerminalRate } from '../clients/terminal.client'
import { hsCodeForCategories } from '../data/hs-codes'
import { resolveItemDimensions } from '../lib/dimensions'
import { buildParcel, type BuiltParcel, type ParcelLine } from '../lib/parcel-builder'
import { selectTiers } from '../lib/tier-selector'
import {
  DOMESTIC_INSURANCE_THRESHOLD_USD,
  QUOTE_CURRENCY,
  QUOTE_TTL_SECONDS,
  type ShippingTier,
} from '../shipping.constants'
import type { LocationCache, ResolvedLocation } from './terminal-locations.service'

export type ValidatedCartItem = CartItemWithArtwork & { effective_price: number }

export interface QuoteDestination {
  countryCode: string
  state: string
  city: string
  postalCode?: string
}

export type QuoteIssueCode =
  | 'SHIPPING_DATA_MISSING'
  | 'NOT_SHIPPABLE_TO_COUNTRY'
  | 'SELLER_ADDRESS_INCOMPLETE'
  | 'NO_RATES_AVAILABLE'
  | 'RATES_UNAVAILABLE'

export interface QuoteIssue {
  code: QuoteIssueCode
  seller_id: string
  artwork_id?: string
  title?: string
  retryable: boolean
}

export interface QuoteOption {
  tier: ShippingTier
  carrier_name: string
  carrier_slug: string
  carrier_logo: string | null
  service_name: string | null
  amount: number
  insurance_fee: number
  total: number
  currency: string
  delivery_eta_days: number
  delivery_time: string | null
  includes_remote_area_fee: number | null
}

export interface QuoteGroup {
  seller_id: string
  seller_name: string
  items: Array<{ artwork_id: string; title: string; quantity: number }>
  insured: boolean
  declared_value: number
  options: QuoteOption[]
}

export interface ShippingQuote {
  quote_id: string | null
  requires_shipping: boolean
  currency: string
  expires_at: string | null
  groups: QuoteGroup[]
  issues: QuoteIssue[]
}

export interface StoredQuote {
  buyer_id: string
  destination: QuoteDestination
  expires_at: string
  groups: Array<
    QuoteGroup & {
      origin: { countryCode: string; state: string; city: string; postalCode?: string }
      parcel: BuiltParcel
    }
  >
}

export interface SellerOrigin {
  countryCode: string
  state: string
  city: string
  postalCode?: string
}

export interface QuoteDeps {
  loadCartItems(buyerId: string, cartItemIds: string[]): Promise<ValidatedCartItem[]>
  loadArtwork(artworkId: string): Promise<Artwork | undefined>
  loadSeller(sellerId: string): Promise<SellerRegistration | undefined>
  locations: {
    resolve(input: { country: string; state: string; city: string }): Promise<ResolvedLocation>
  }
  packaging: { ensure(parcel: BuiltParcel): Promise<string> }
  terminal: {
    getQuotes(request: TerminalQuoteRequest): Promise<TerminalRate[]>
    getInsurancePremium(input: {
      currency: string
      parcel_value: number
      insurance_type: 'local' | 'export'
    }): Promise<{ premium: number; currency: string }>
  }
  cache: LocationCache
  keys: { quote(id: string): string; dedupe(hash: string): string }
  ttl: { quote: number; dedupe: number }
  canShipToCountry(scope: Artwork['physical_details'], countryCode: string): boolean
  now(): Date
  newId(): string
}

const TRANSIENT_CODES = new Set(['TERMINAL_UNAVAILABLE', 'TERMINAL_TIMEOUT', 'TERMINAL_UNREACHABLE'])
const FATAL_CODES = new Set(['SHIPPING_NOT_CONFIGURED', 'TERMINAL_AUTH_FAILED'])

const round2 = (value: number) => Math.round(value * 100) / 100

class GroupFailure extends Error {
  constructor(public readonly issues: QuoteIssue[]) {
    super('Seller group could not be quoted')
  }
}

export function createShippingQuoteService(deps: QuoteDeps) {
  function variantSku(artwork: Artwork, optionId: string | undefined): string | null {
    if (!optionId) return null
    const option = artwork.variants.flatMap((variant) => variant.options).find((o) => o.id === optionId)
    return option?.sku ?? null
  }

  function sellerOrigin(sellerId: string, registration: SellerRegistration | undefined): SellerOrigin {
    const incomplete = (): never => {
      throw new GroupFailure([{ code: 'SELLER_ADDRESS_INCOMPLETE', seller_id: sellerId, retryable: false }])
    }
    if (!registration || registration.status !== 'APPROVED') return incomplete()
    if (!registration.city?.trim() || !registration.state.trim() || !registration.country.trim()) return incomplete()

    const postalCode = registration.postal_code?.trim()
    return {
      countryCode: registration.country.trim().toUpperCase(),
      state: registration.state,
      city: registration.city,
      ...(postalCode ? { postalCode } : {}),
    }
  }

  async function fetchRates(request: TerminalQuoteRequest): Promise<TerminalRate[]> {
    const hash = createHash('sha256').update(JSON.stringify(request)).digest('hex')
    const key = deps.keys.dedupe(hash)
    const cached = await deps.cache.get<TerminalRate[]>(key)
    if (cached) return cached
    const rates = await deps.terminal.getQuotes(request)
    await deps.cache.set(key, rates, deps.ttl.dedupe)
    return rates
  }

  function usableRates(rates: TerminalRate[]): TerminalRate[] {
    return rates.filter(
      (rate) =>
        Number.isFinite(rate.amount) &&
        rate.amount > 0 &&
        rate.currency === QUOTE_CURRENCY &&
        Number.isFinite(rate.delivery_eta) &&
        rate.dropoff_required !== true,
    )
  }

  function remoteFeeIncluded(rate: TerminalRate): number | null {
    const remote = rate.metadata?.remote_area
    if (
      remote?.status === 'remote' &&
      remote.collection_required === true &&
      typeof remote.amount === 'number' &&
      remote.amount > 0 &&
      remote.currency === rate.currency
    ) {
      return round2(remote.amount)
    }
    return null
  }

  async function quoteGroup(
    sellerId: string,
    items: ValidatedCartItem[],
    destination: QuoteDestination,
    destinationLocation: ResolvedLocation,
  ): Promise<{ group: StoredQuote['groups'][number]; expiresAt: Date }> {
    const issues: QuoteIssue[] = []
    const lines: ParcelLine[] = []
    const artworks = await Promise.all(items.map((item) => deps.loadArtwork(item.artwork_id)))

    items.forEach((item, index) => {
      const artwork = artworks[index]
      const base = { seller_id: sellerId, artwork_id: item.artwork_id, title: item.artwork.title, retryable: false }
      if (!artwork) {
        issues.push({ ...base, code: 'SHIPPING_DATA_MISSING' })
        return
      }
      const dimensions = resolveItemDimensions(artwork.physical_details, variantSku(artwork, item.variant_snapshot?.option_id))
      if (!dimensions) {
        issues.push({ ...base, code: 'SHIPPING_DATA_MISSING' })
        return
      }
      if (!deps.canShipToCountry(artwork.physical_details, destination.countryCode)) {
        issues.push({ ...base, code: 'NOT_SHIPPABLE_TO_COUNTRY' })
        return
      }
      lines.push({
        artworkId: item.artwork_id,
        title: item.artwork.title,
        quantity: item.quantity,
        unitPrice: item.effective_price,
        hsCode: hsCodeForCategories(artwork.categories),
        dimensions,
      })
    })
    if (issues.length > 0) throw new GroupFailure(issues)

    const origin = sellerOrigin(sellerId, await deps.loadSeller(sellerId))
    const parcel = buildParcel(lines, QUOTE_CURRENCY)

    try {
      const [originLocation, packagingId] = await Promise.all([
        deps.locations.resolve({ country: origin.countryCode, state: origin.state, city: origin.city }),
        deps.packaging.ensure(parcel),
      ])

      const rates = usableRates(
        await fetchRates({
          pickup_address: {
            city: originLocation.city,
            state: originLocation.state,
            country: origin.countryCode,
            ...(origin.postalCode ? { zip: origin.postalCode } : {}),
          },
          delivery_address: {
            city: destinationLocation.city,
            state: destinationLocation.state,
            country: destination.countryCode,
            ...(destination.postalCode ? { zip: destination.postalCode } : {}),
          },
          parcel: {
            items: parcel.items,
            description: 'Original artwork',
            weight_unit: 'kg',
            packaging_id: packagingId,
          },
          currency: QUOTE_CURRENCY,
        }),
      )

      if (rates.length === 0) {
        throw new GroupFailure([{ code: 'NO_RATES_AVAILABLE', seller_id: sellerId, retryable: false }])
      }

      const selection = selectTiers(
        rates.map((rate) => ({ rate, amount: rate.amount, etaMinutes: rate.delivery_eta })),
      )

      const international = origin.countryCode !== destination.countryCode
      const insured = international || parcel.declaredValue >= DOMESTIC_INSURANCE_THRESHOLD_USD
      const needsPremium = insured && Object.values(selection).some((entry) => entry && !entry.rate.includes_insurance)
      const premium = needsPremium
        ? round2(
            (
              await deps.terminal.getInsurancePremium({
                currency: QUOTE_CURRENCY,
                parcel_value: parcel.declaredValue,
                insurance_type: international ? 'export' : 'local',
              })
            ).premium,
          )
        : 0

      let expiresAt = new Date(deps.now().getTime() + QUOTE_TTL_SECONDS * 1000)
      const options: QuoteOption[] = []
      for (const [tier, entry] of Object.entries(selection) as Array<[ShippingTier, NonNullable<(typeof selection)[ShippingTier]>]>) {
        const { rate } = entry
        const insuranceFee = insured && !rate.includes_insurance ? premium : 0
        const remoteExpiry = rate.metadata?.remote_area?.expires_at
        if (remoteExpiry) {
          const parsed = new Date(remoteExpiry)
          if (!Number.isNaN(parsed.getTime()) && parsed < expiresAt) expiresAt = parsed
        }
        options.push({
          tier,
          carrier_name: rate.carrier_name,
          carrier_slug: rate.carrier_slug,
          carrier_logo: rate.carrier_logo ?? null,
          service_name: rate.carrier_rate_description ?? null,
          amount: round2(rate.amount),
          insurance_fee: insuranceFee,
          total: round2(rate.amount + insuranceFee),
          currency: QUOTE_CURRENCY,
          delivery_eta_days: Math.max(1, Math.ceil(rate.delivery_eta / 1440)),
          delivery_time: rate.delivery_time ?? null,
          includes_remote_area_fee: remoteFeeIncluded(rate),
        })
      }
      options.sort((a, b) => a.total - b.total)

      return {
        expiresAt,
        group: {
          seller_id: sellerId,
          seller_name: items[0]?.artwork.seller_name ?? '',
          items: items.map((item) => ({
            artwork_id: item.artwork_id,
            title: item.artwork.title,
            quantity: item.quantity,
          })),
          insured,
          declared_value: parcel.declaredValue,
          options,
          origin,
          parcel,
        },
      }
    } catch (error) {
      if (error instanceof GroupFailure) throw error
      if (error instanceof AppError) {
        if (FATAL_CODES.has(error.code)) throw error
        if (TRANSIENT_CODES.has(error.code)) {
          throw new GroupFailure([{ code: 'RATES_UNAVAILABLE', seller_id: sellerId, retryable: true }])
        }
        if (error.code === 'TERMINAL_REJECTED') {
          throw new GroupFailure([{ code: 'NO_RATES_AVAILABLE', seller_id: sellerId, retryable: false }])
        }
      }
      throw error
    }
  }

  return {
    async quote(input: {
      buyerId: string
      cartItemIds: string[]
      destination: QuoteDestination
    }): Promise<ShippingQuote> {
      const items = await deps.loadCartItems(input.buyerId, input.cartItemIds)
      const physical = items.filter((item) => item.artwork.artwork_format === 'PHYSICAL')

      if (physical.length === 0) {
        return { quote_id: null, requires_shipping: false, currency: QUOTE_CURRENCY, expires_at: null, groups: [], issues: [] }
      }

      const bySeller = new Map<string, ValidatedCartItem[]>()
      for (const item of physical) {
        const sellerId = item.artwork.seller_id
        bySeller.set(sellerId, [...(bySeller.get(sellerId) ?? []), item])
      }

      const destinationLocation = await deps.locations.resolve({
        country: input.destination.countryCode,
        state: input.destination.state,
        city: input.destination.city,
      })

      const outcomes = await Promise.allSettled(
        [...bySeller.entries()].map(([sellerId, sellerItems]) =>
          quoteGroup(sellerId, sellerItems, input.destination, destinationLocation),
        ),
      )

      const groups: StoredQuote['groups'] = []
      const issues: QuoteIssue[] = []
      let expiresAt: Date | null = null

      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled') {
          groups.push(outcome.value.group)
          if (!expiresAt || outcome.value.expiresAt < expiresAt) expiresAt = outcome.value.expiresAt
        } else if (outcome.reason instanceof GroupFailure) {
          issues.push(...outcome.reason.issues)
        } else {
          throw outcome.reason
        }
      }

      if (groups.length === 0 || !expiresAt) {
        return { quote_id: null, requires_shipping: true, currency: QUOTE_CURRENCY, expires_at: null, groups: [], issues }
      }

      const quoteId = deps.newId()
      const stored: StoredQuote = {
        buyer_id: input.buyerId,
        destination: input.destination,
        expires_at: expiresAt.toISOString(),
        groups,
      }
      await deps.cache.set(deps.keys.quote(quoteId), stored, deps.ttl.quote)

      return {
        quote_id: quoteId,
        requires_shipping: true,
        currency: QUOTE_CURRENCY,
        expires_at: stored.expires_at,
        groups: groups.map(({ origin: _origin, parcel: _parcel, ...publicGroup }) => publicGroup),
        issues,
      }
    },

    async getStoredQuote(quoteId: string, buyerId: string): Promise<StoredQuote> {
      const stored = await deps.cache.get<StoredQuote>(deps.keys.quote(quoteId))
      if (!stored || stored.buyer_id !== buyerId) throw new NotFoundError('Shipping quote')
      if (new Date(stored.expires_at) <= deps.now()) {
        throw new AppError('Shipping quote has expired', 409, 'QUOTE_EXPIRED')
      }
      return stored
    },
  }
}
