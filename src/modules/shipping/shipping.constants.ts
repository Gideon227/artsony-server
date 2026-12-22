export const QUOTE_CURRENCY = 'USD'

// The platform prices in USD and settles in USDT at 1:1, so an order in either
// currency can carry a USD shipping quote.
export const SHIPPING_ORDER_CURRENCIES: readonly string[] = ['USD', 'USDT']

export const SHIPPING_TIERS = ['STANDARD', 'EXPRESS', 'PRIORITY'] as const
export type ShippingTier = (typeof SHIPPING_TIERS)[number]

export const BOX_PADDING_CM = 4
export const BUCKET_STEP_CM = 5
export const PACKAGING_KG_PER_M2 = 0.8
export const MIN_PACKAGING_KG = 0.1

export const DOMESTIC_INSURANCE_THRESHOLD_USD = 100

export const QUOTE_TTL_SECONDS = 10 * 60
export const MAX_QUOTE_ITEMS = 50
