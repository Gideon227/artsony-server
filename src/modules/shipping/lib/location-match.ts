const NOISE_WORDS = new Set([
  'state', 'province', 'county', 'district', 'region', 'department', 'governorate',
  'prefecture', 'municipality', 'city', 'of', 'the', 'territory',
])

const ALIASES: Record<string, string> = {
  fct: 'federal capital territory',
  abuja: 'federal capital territory',
}

export function normaliseLocationName(value: string): string {
  const folded = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
  const aliased = ALIASES[folded] ?? folded
  const tokens = aliased.split(/\s+/).filter((token) => token && !NOISE_WORDS.has(token))
  return tokens.join(' ')
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0] as number
    previous[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j] as number
      previous[j] = Math.min(
        above + 1,
        (previous[j - 1] as number) + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      diagonal = above
    }
  }
  return previous[b.length] as number
}

export function matchLocation<T extends { name: string }>(input: string, candidates: readonly T[]): T | null {
  const target = normaliseLocationName(input)
  if (!target) return null

  const normalised = candidates.map((candidate) => ({ candidate, key: normaliseLocationName(candidate.name) }))

  const exact = normalised.find((entry) => entry.key === target)
  if (exact) return exact.candidate

  if (target.length >= 4) {
    const contained = normalised.filter((entry) => entry.key.includes(target) || target.includes(entry.key))
    if (contained.length === 1) return (contained[0] as (typeof normalised)[number]).candidate
  }

  if (target.length >= 5) {
    const tolerance = Math.max(1, Math.floor(target.length * 0.2))
    const close = normalised
      .map((entry) => ({ entry, distance: editDistance(target, entry.key) }))
      .filter(({ distance }) => distance <= tolerance)
      .sort((a, b) => a.distance - b.distance)
    const best = close[0]
    if (best && (!close[1] || close[1].distance > best.distance)) return best.entry.candidate
  }

  return null
}
