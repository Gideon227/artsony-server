const CATEGORY_HS_CODES: Record<string, string> = {
  sculpting: '9703',
  assemblage: '9703',
  metal: '9703',
  ceramics: '6913',
  photography: '4911',
}

export const DEFAULT_ARTWORK_HS_CODE = '9701'

export function hsCodeForCategories(categories: readonly string[]): string {
  for (const category of categories) {
    const code = CATEGORY_HS_CODES[category.trim().toLowerCase()]
    if (code) return code
  }
  return DEFAULT_ARTWORK_HS_CODE
}
