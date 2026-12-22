import { createHash } from 'node:crypto'
import { AppError } from '@/common/errors'
import type { TerminalAddressValidation } from '../clients/terminal.client'
import type { LocationCache } from './terminal-locations.service'

export const ADDRESS_VALIDATION_COUNTRIES: ReadonlySet<string> = new Set([
  'AN', 'AR', 'AW', 'AU', 'AT', 'BS', 'BB', 'BE', 'BM', 'BR', 'CA', 'KY', 'CL', 'CO', 'CR', 'CZ', 'DK', 'DO',
  'EE', 'FI', 'FR', 'DE', 'GR', 'GT', 'HK', 'IT', 'JM', 'MY', 'MX', 'NL', 'NZ', 'PA', 'PE', 'PT', 'SG', 'ZA',
  'ES', 'SE', 'CH', 'TT', 'GB', 'US', 'UY', 'VE',
])

export interface AddressToValidate {
  countryCode: string
  state: string
  city: string
  line1: string
  line2?: string
  postalCode?: string
}

export type AddressValidationStatus = 'valid' | 'corrected' | 'invalid' | 'skipped' | 'unavailable'

export interface AddressValidationResult {
  status: AddressValidationStatus
  reason?: 'COUNTRY_NOT_SUPPORTED' | 'POSTAL_CODE_REQUIRED'
  suggestion?: { line1?: string; city?: string; postal_code?: string; country_code?: string }
  messages: Array<{ code: string; field?: string; severity?: string; message: string }>
}

export interface AddressValidationDeps {
  terminal: {
    validateAddress(input: {
      city: string
      state: string
      country: string
      line1: string
      line2?: string
      zip: string
    }): Promise<TerminalAddressValidation>
  }
  cache: LocationCache
  cacheKey(hash: string): string
  ttlSeconds: number
}

const normalise = (value: string | undefined) => (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

const PASSTHROUGH_CODES = new Set(['TERMINAL_AUTH_FAILED', 'SHIPPING_NOT_CONFIGURED'])

export function createAddressValidationService(deps: AddressValidationDeps) {
  return {
    async validate(address: AddressToValidate): Promise<AddressValidationResult> {
      const country = address.countryCode.trim().toUpperCase()
      const postalCode = address.postalCode?.trim()

      if (!ADDRESS_VALIDATION_COUNTRIES.has(country)) {
        return { status: 'skipped', reason: 'COUNTRY_NOT_SUPPORTED', messages: [] }
      }
      if (!postalCode) {
        return { status: 'skipped', reason: 'POSTAL_CODE_REQUIRED', messages: [] }
      }

      const hash = createHash('sha256')
        .update(
          [country, address.state, address.city, address.line1, address.line2, postalCode]
            .map(normalise)
            .join('|'),
        )
        .digest('hex')

      const cached = await deps.cache.get<AddressValidationResult>(deps.cacheKey(hash))
      if (cached) return cached

      let response: TerminalAddressValidation
      try {
        response = await deps.terminal.validateAddress({
          city: address.city,
          state: address.state,
          country,
          line1: address.line1,
          ...(address.line2 ? { line2: address.line2 } : {}),
          zip: postalCode,
        })
      } catch (error) {
        if (error instanceof AppError && PASSTHROUGH_CODES.has(error.code)) throw error
        return { status: 'unavailable', messages: [] }
      }

      const messages = (response.validation_messages ?? []).map((m) => ({
        code: m.code,
        ...(m.field ? { field: m.field } : {}),
        ...(m.severity ? { severity: m.severity } : {}),
        message: m.message,
      }))

      let result: AddressValidationResult
      if (!response.is_valid) {
        result = { status: 'invalid', messages }
      } else {
        const suggested = response.suggested_address
        const differs =
          response.suggestion_provided === true &&
          !!suggested &&
          (normalise(suggested.line1) !== normalise(address.line1) ||
            normalise(suggested.city) !== normalise(address.city) ||
            normalise(suggested.zip) !== normalise(postalCode))

        result =
          differs && suggested
            ? {
                status: 'corrected',
                messages,
                suggestion: {
                  ...(suggested.line1 ? { line1: suggested.line1 } : {}),
                  ...(suggested.city ? { city: suggested.city } : {}),
                  ...(suggested.zip ? { postal_code: suggested.zip } : {}),
                  ...(suggested.country ? { country_code: suggested.country } : {}),
                },
              }
            : { status: 'valid', messages }
      }

      await deps.cache.set(deps.cacheKey(hash), result, deps.ttlSeconds)
      return result
    },
  }
}
