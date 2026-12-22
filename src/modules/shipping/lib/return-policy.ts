import { PLATFORM_SERVICE_FEE_RATE } from '@/common/types/commerce.types'

export const RETURN_WINDOW_DAYS = 3

export const RETURN_REASON_CODES = ['DAMAGED', 'NOT_AS_DESCRIBED', 'WRONG_ITEM', 'CHANGED_MIND', 'OTHER'] as const
export type ReturnReasonCode = (typeof RETURN_REASON_CODES)[number]

const DAY_MS = 86_400_000
const round2 = (value: number) => Math.round(value * 100) / 100

export function returnWindowEndsAt(deliveredAt: Date): Date {
  return new Date(deliveredAt.getTime() + RETURN_WINDOW_DAYS * DAY_MS)
}

export function isWithinReturnWindow(deliveredAt: Date, now: Date): boolean {
  return now.getTime() <= returnWindowEndsAt(deliveredAt).getTime()
}

/**
 * Money movement when a returned item reaches the seller.
 *
 * The buyer gets back the item price less the platform fee (the rule the
 * existing refund flow already applies), minus what the return shipment cost,
 * which the buyer bears. The seller's earnings for the item are reversed in
 * full, so the platform keeps its fee exactly as it does on any refund. If the
 * return shipping exceeds the refund the buyer receives nothing and the platform
 * absorbs the remainder.
 */
export function computeReturnSettlement(input: { lineTotal: number; returnShippingCost: number }): {
  itemRefund: number
  returnShippingCharged: number
  buyerRefund: number
  sellerReversal: number
  platformAbsorbed: number
} {
  const itemRefund = round2(input.lineTotal * (1 - PLATFORM_SERVICE_FEE_RATE))
  const returnShippingCharged = round2(Math.min(Math.max(input.returnShippingCost, 0), itemRefund))
  return {
    itemRefund,
    returnShippingCharged,
    buyerRefund: round2(itemRefund - returnShippingCharged),
    sellerReversal: itemRefund,
    platformAbsorbed: round2(Math.max(input.returnShippingCost - returnShippingCharged, 0)),
  }
}
