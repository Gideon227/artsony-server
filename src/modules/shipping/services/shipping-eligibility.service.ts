import type { PhysicalDetails } from '@/common/types/artwork.types'
import { REGION_GROUPS, subRegionOfCountry } from '../data/sub-regions'

type ShippingScope = Pick<PhysicalDetails, 'ships_worldwide' | 'shipping_regions'>

function expandRegions(regionIds: readonly string[]): Set<string> {
  const expanded = new Set<string>()
  for (const id of regionIds) {
    const group = REGION_GROUPS[id]
    if (group) group.forEach((child) => expanded.add(child))
    else expanded.add(id)
  }
  return expanded
}

export function canShipToCountry(scope: ShippingScope | null | undefined, countryCode: string): boolean {
  if (!scope) return false
  if (scope.ships_worldwide) return true

  const subRegion = subRegionOfCountry(countryCode)
  if (!subRegion) return false

  return expandRegions(scope.shipping_regions ?? []).has(subRegion)
}
