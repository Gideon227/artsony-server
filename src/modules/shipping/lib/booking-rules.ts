import type { TerminalRate } from '../clients/terminal.client'
import type { ShippingTier } from '../shipping.constants'

export const PRICE_DRIFT_TOLERANCE = 0.1
export const PRICE_DRIFT_FLOOR_USD = 1

export type BookingFailureKind = 'NEEDS_ADDRESS_FIX' | 'AWAITING_FUNDING' | 'FAILED'

const normalise = (value: string | undefined) => (value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export function pickBookedRate(
  rates: readonly TerminalRate[],
  chosen: { carrierSlug: string; carrierName: string; quotedAmount: number; currency: string },
): TerminalRate | null {
  const sameCarrier = rates.filter(
    (rate) =>
      rate.currency === chosen.currency &&
      !!(rate.rate_id ?? rate.id) &&
      rate.dropoff_required !== true &&
      (normalise(rate.carrier_slug) === normalise(chosen.carrierSlug) ||
        normalise(rate.carrier_name) === normalise(chosen.carrierName)),
  )
  if (sameCarrier.length === 0) return null

  return [...sameCarrier].sort(
    (a, b) => Math.abs(a.amount - chosen.quotedAmount) - Math.abs(b.amount - chosen.quotedAmount),
  )[0] as TerminalRate
}

export function priceDriftAllowed(quotedAmount: number, bookedAmount: number): boolean {
  const ceiling = Math.max(quotedAmount * (1 + PRICE_DRIFT_TOLERANCE), quotedAmount + PRICE_DRIFT_FLOOR_USD)
  return bookedAmount <= ceiling + 1e-9
}

export function classifyTerminalRejection(message: string): BookingFailureKind {
  if (/zip|postal|postcode/i.test(message)) return 'NEEDS_ADDRESS_FIX'
  if (/insufficient|balance|fund|wallet/i.test(message)) return 'AWAITING_FUNDING'
  return 'FAILED'
}

export const TIER_SERVICE_TYPE: Record<ShippingTier, 'STANDARD' | 'EXPRESS' | 'PRIORITY'> = {
  STANDARD: 'STANDARD',
  EXPRESS: 'EXPRESS',
  PRIORITY: 'PRIORITY',
}

export function splitName(fullName: string): { first_name: string; last_name: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean)
  const first = parts[0] ?? 'Customer'
  return { first_name: first, last_name: parts.slice(1).join(' ') || first }
}
