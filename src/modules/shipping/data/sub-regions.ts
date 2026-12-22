export const SUB_REGION_IDS = [
  'north_africa',
  'west_africa',
  'east_africa',
  'central_africa',
  'south_africa',
  'east_asia',
  'southeast_asia',
  'south_asia',
  'middle_east',
  'western_europe',
  'southern_europe',
  'northern_europe',
  'us_canada',
  'caribbean_central',
  'northern_andean',
  'southern_cone_brazil',
  'australasia',
  'pacific_islands',
] as const

export type SubRegionId = (typeof SUB_REGION_IDS)[number]

export const REGION_GROUPS: Record<string, readonly SubRegionId[]> = {
  africa: ['north_africa', 'west_africa', 'east_africa', 'central_africa', 'south_africa'],
  asia: ['east_asia', 'southeast_asia', 'south_asia', 'middle_east'],
  europe: ['western_europe', 'southern_europe', 'northern_europe'],
  north_america: ['us_canada', 'caribbean_central'],
  south_america: ['northern_andean', 'southern_cone_brazil'],
  oceania: ['australasia', 'pacific_islands'],
}

const SUB_REGION_COUNTRIES: Record<SubRegionId, readonly string[]> = {
  north_africa: ['DZ', 'EG', 'LY', 'MA', 'SD', 'TN', 'EH'],
  west_africa: ['BJ', 'BF', 'CV', 'CI', 'GM', 'GH', 'GN', 'GW', 'LR', 'ML', 'MR', 'NE', 'NG', 'SN', 'SL', 'TG'],
  east_africa: ['BI', 'KM', 'DJ', 'ER', 'ET', 'KE', 'MG', 'MU', 'RW', 'SC', 'SO', 'SS', 'TZ', 'UG', 'YT', 'RE'],
  central_africa: ['AO', 'CM', 'CF', 'TD', 'CG', 'CD', 'GQ', 'GA', 'ST'],
  south_africa: ['BW', 'SZ', 'LS', 'MW', 'MZ', 'NA', 'ZA', 'ZM', 'ZW'],
  east_asia: ['CN', 'HK', 'JP', 'KP', 'KR', 'MO', 'MN', 'TW'],
  southeast_asia: ['BN', 'KH', 'ID', 'LA', 'MY', 'MM', 'PH', 'SG', 'TH', 'TL', 'VN'],
  south_asia: ['AF', 'BD', 'BT', 'IN', 'LK', 'MV', 'NP', 'PK'],
  middle_east: ['AE', 'BH', 'IL', 'IQ', 'IR', 'JO', 'KW', 'LB', 'OM', 'PS', 'QA', 'SA', 'SY', 'YE'],
  western_europe: ['AT', 'BE', 'FR', 'DE', 'IE', 'LI', 'LU', 'MC', 'NL', 'CH', 'GB'],
  southern_europe: ['AD', 'AL', 'BA', 'CY', 'ES', 'GR', 'HR', 'IT', 'ME', 'MK', 'MT', 'PT', 'RS', 'SI', 'SM', 'VA', 'XK'],
  northern_europe: ['DK', 'EE', 'FI', 'IS', 'LV', 'LT', 'NO', 'SE'],
  us_canada: ['US', 'CA'],
  caribbean_central: [
    'AG', 'AW', 'BS', 'BB', 'BZ', 'CR', 'CU', 'CW', 'DM', 'DO', 'SV', 'GD', 'GT', 'HT', 'HN', 'JM',
    'MX', 'NI', 'PA', 'PR', 'KN', 'LC', 'VC', 'TT',
  ],
  northern_andean: ['BO', 'CO', 'EC', 'GY', 'PE', 'SR', 'VE'],
  southern_cone_brazil: ['AR', 'BR', 'CL', 'PY', 'UY'],
  australasia: ['AU', 'NZ'],
  pacific_islands: ['FJ', 'FM', 'KI', 'MH', 'NR', 'PG', 'PW', 'SB', 'TO', 'TV', 'VU', 'WS'],
}

const COUNTRY_TO_SUB_REGION: ReadonlyMap<string, SubRegionId> = new Map(
  (Object.entries(SUB_REGION_COUNTRIES) as [SubRegionId, readonly string[]][]).flatMap(
    ([subRegion, countries]) => countries.map((country) => [country, subRegion] as const),
  ),
)

export function subRegionOfCountry(countryCode: string): SubRegionId | null {
  return COUNTRY_TO_SUB_REGION.get(countryCode.trim().toUpperCase()) ?? null
}
