import { ValidationError } from '@/common/errors'
import type { PhysicalDetails } from '@/common/types/artwork.types'

const DIMENSION_KEYS = ['length', 'width', 'height', 'weight'] as const

type DimensionKey = (typeof DIMENSION_KEYS)[number]

const isPositiveNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

export function normalizePhysicalDetails<T extends Partial<PhysicalDetails>>(
  details: T,
): T & { unit: PhysicalDetails['unit'] } {
  return { ...details, unit: details.unit ?? 'cm' }
}

export function missingShippingFields(details: Partial<PhysicalDetails>): DimensionKey[] {
  return DIMENSION_KEYS.filter((key) => !isPositiveNumber(details[key]))
}

export function assertPhysicalDetailsValid(
  details: Partial<PhysicalDetails>,
  options: { requireComplete: boolean },
): void {
  const invalid = DIMENSION_KEYS.filter(
    (key) => details[key] !== undefined && details[key] !== null && !isPositiveNumber(details[key]),
  )
  if (invalid.length > 0) {
    throw new ValidationError('Validation failed', {
      physical_details: `${invalid.join(', ')} must be positive numbers`,
    })
  }

  if (!options.requireComplete) return

  const missing = missingShippingFields(details)
  if (missing.length > 0) {
    throw new ValidationError('Validation failed', {
      physical_details: `${missing.join(', ')} required to publish a physical listing (dimensions in cm or in, weight in kg)`,
    })
  }
}
