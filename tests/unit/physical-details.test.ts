import {
  assertPhysicalDetailsValid,
  missingShippingFields,
  normalizePhysicalDetails,
} from '../../src/modules/artwork/lib/physical-details'
import { ValidationError } from '../../src/common/errors'

const complete = { length: 50, width: 40, height: 4, weight: 2.5, unit: 'cm' as const }

describe('normalizePhysicalDetails', () => {
  it('defaults the unit to cm', () => {
    expect(normalizePhysicalDetails({ length: 1 }).unit).toBe('cm')
  })

  it('keeps an explicit unit', () => {
    expect(normalizePhysicalDetails({ unit: 'in' }).unit).toBe('in')
  })
})

describe('missingShippingFields', () => {
  it('reports absent, zero, negative and non-finite values', () => {
    expect(missingShippingFields({ length: 1, width: 0, height: -2, weight: Number.NaN })).toEqual([
      'width',
      'height',
      'weight',
    ])
  })

  it('reports nothing for a complete record', () => {
    expect(missingShippingFields(complete)).toEqual([])
  })
})

describe('assertPhysicalDetailsValid', () => {
  it('allows partial details for drafts', () => {
    expect(() => assertPhysicalDetailsValid({ length: 10 }, { requireComplete: false })).not.toThrow()
  })

  it('rejects present but non-positive values even for drafts', () => {
    expect(() => assertPhysicalDetailsValid({ width: 0 }, { requireComplete: false })).toThrow(ValidationError)
    expect(() => assertPhysicalDetailsValid({ weight: -1 }, { requireComplete: false })).toThrow(ValidationError)
  })

  it('rejects string numbers', () => {
    expect(() =>
      assertPhysicalDetailsValid({ length: '10' as unknown as number }, { requireComplete: false }),
    ).toThrow(ValidationError)
  })

  it('requires width and weight to publish', () => {
    let caught: ValidationError | undefined
    try {
      assertPhysicalDetailsValid({ length: 10, height: 10 }, { requireComplete: true })
    } catch (error) {
      caught = error as ValidationError
    }
    expect(caught).toBeInstanceOf(ValidationError)
    expect(caught?.fields?.['physical_details']).toMatch(/^width, weight required/)
  })

  it('accepts complete details to publish', () => {
    expect(() => assertPhysicalDetailsValid(complete, { requireComplete: true })).not.toThrow()
  })
})
