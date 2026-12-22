import { canShipToCountry } from '../../src/modules/shipping/services/shipping-eligibility.service'
import { subRegionOfCountry, SUB_REGION_IDS } from '../../src/modules/shipping/data/sub-regions'

describe('subRegionOfCountry', () => {
  it('maps countries case-insensitively', () => {
    expect(subRegionOfCountry('NG')).toBe('west_africa')
    expect(subRegionOfCountry(' ng ')).toBe('west_africa')
    expect(subRegionOfCountry('gb')).toBe('western_europe')
  })

  it('returns null for unmapped countries', () => {
    expect(subRegionOfCountry('PL')).toBeNull()
    expect(subRegionOfCountry('ZZ')).toBeNull()
    expect(subRegionOfCountry('')).toBeNull()
  })

  it('assigns every country to exactly one sub-region', () => {
    const seen = new Map<string, string>()
    const probes = ['NG', 'GH', 'KE', 'ZA', 'EG', 'US', 'CA', 'MX', 'BR', 'AR', 'AU', 'FJ', 'JP', 'IN', 'AE', 'DE', 'IT', 'SE']
    for (const code of probes) {
      const region = subRegionOfCountry(code)
      expect(region).not.toBeNull()
      expect(SUB_REGION_IDS).toContain(region)
      expect(seen.has(code)).toBe(false)
      seen.set(code, region as string)
    }
  })
})

describe('canShipToCountry', () => {
  it('allows Nigeria when the artwork ships to west africa', () => {
    expect(canShipToCountry({ ships_worldwide: false, shipping_regions: ['west_africa'] }, 'NG')).toBe(true)
  })

  it('rejects countries outside the selected sub-regions', () => {
    expect(canShipToCountry({ ships_worldwide: false, shipping_regions: ['west_africa'] }, 'KE')).toBe(false)
  })

  it('allows everything when shipping worldwide, including unmapped countries', () => {
    expect(canShipToCountry({ ships_worldwide: true, shipping_regions: [] }, 'PL')).toBe(true)
  })

  it('rejects unmapped countries unless shipping worldwide', () => {
    expect(canShipToCountry({ ships_worldwide: false, shipping_regions: ['western_europe'] }, 'PL')).toBe(false)
  })

  it('treats a parent region as all of its sub-regions', () => {
    expect(canShipToCountry({ ships_worldwide: false, shipping_regions: ['africa'] }, 'KE')).toBe(true)
    expect(canShipToCountry({ ships_worldwide: false, shipping_regions: ['africa'] }, 'US')).toBe(false)
  })

  it('rejects when no regions are selected and not worldwide', () => {
    expect(canShipToCountry({ ships_worldwide: false, shipping_regions: [] }, 'NG')).toBe(false)
  })

  it('rejects missing shipping scope', () => {
    expect(canShipToCountry(null, 'NG')).toBe(false)
    expect(canShipToCountry(undefined, 'NG')).toBe(false)
  })
})
