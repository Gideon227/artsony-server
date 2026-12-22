import type { PhysicalDetails } from '@/common/types/artwork.types'

export interface ItemDimensions {
  lengthCm: number
  widthCm: number
  heightCm: number
  weightKg: number
}

interface RawDimensions {
  length?: unknown
  width?: unknown
  breadth?: unknown
  height?: unknown
  weight?: unknown
}

const CM_PER_UNIT = { cm: 1, in: 2.54 } as const

const positive = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null

export function toCentimetres(value: number, unit: PhysicalDetails['unit'] | undefined): number {
  return value * CM_PER_UNIT[unit ?? 'cm']
}

export function decodeVariantDimensions(sku: string | null | undefined): RawDimensions {
  if (!sku) return {}
  try {
    const parsed: unknown = JSON.parse(sku)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as RawDimensions) : {}
  } catch {
    return {}
  }
}

export function resolveItemDimensions(
  base: Partial<PhysicalDetails> | null | undefined,
  variantSku: string | null | undefined,
): ItemDimensions | null {
  const variant = decodeVariantDimensions(variantSku)
  const length = positive(variant.length) ?? positive(base?.length)
  const width = positive(variant.width) ?? positive(variant.breadth) ?? positive(base?.width)
  const height = positive(variant.height) ?? positive(base?.height)
  const weight = positive(variant.weight) ?? positive(base?.weight)

  if (length === null || width === null || height === null || weight === null) return null

  const unit = base?.unit
  return {
    lengthCm: toCentimetres(length, unit),
    widthCm: toCentimetres(width, unit),
    heightCm: toCentimetres(height, unit),
    weightKg: weight,
  }
}
