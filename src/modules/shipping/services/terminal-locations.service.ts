import { AppError } from '@/common/errors'
import { matchLocation } from '../lib/location-match'
import type { TerminalCity, TerminalState } from '../clients/terminal.client'

export interface LocationCache {
  get<T>(key: string): Promise<T | null>
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>
}

export interface TerminalLocationDeps {
  terminal: {
    getStates(countryCode: string): Promise<TerminalState[]>
    getCities(countryCode: string, stateCode?: string): Promise<TerminalCity[]>
  }
  cache: LocationCache
  keys: {
    states(country: string): string
    cities(country: string, stateCode: string): string
  }
  ttlSeconds: number
}

export interface ResolvedLocation {
  state: string
  city: string
  stateMatched: boolean
  cityMatched: boolean
}

const TRANSIENT_CODES = new Set(['TERMINAL_UNAVAILABLE', 'TERMINAL_TIMEOUT', 'TERMINAL_UNREACHABLE', 'TERMINAL_REJECTED'])

const isTransient = (error: unknown): boolean =>
  error instanceof AppError && TRANSIENT_CODES.has(error.code)

export function createTerminalLocationService(deps: TerminalLocationDeps) {
  async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = await deps.cache.get<T>(key)
    if (hit) return hit
    const value = await load()
    await deps.cache.set(key, value, deps.ttlSeconds)
    return value
  }

  return {
    async resolve(input: { country: string; state: string; city: string }): Promise<ResolvedLocation> {
      const country = input.country.trim().toUpperCase()
      const fallback: ResolvedLocation = {
        state: input.state.trim(),
        city: input.city.trim(),
        stateMatched: false,
        cityMatched: false,
      }

      try {
        const states = await cached(deps.keys.states(country), () => deps.terminal.getStates(country))
        const state = matchLocation(input.state, states)
        if (!state) return fallback

        const resolved: ResolvedLocation = { ...fallback, state: state.name, stateMatched: true }
        const cities = await cached(deps.keys.cities(country, state.isoCode), () =>
          deps.terminal.getCities(country, state.isoCode),
        )
        const city = matchLocation(input.city, cities)
        return city ? { ...resolved, city: city.name, cityMatched: true } : resolved
      } catch (error) {
        if (isTransient(error)) return fallback
        throw error
      }
    },
  }
}
