import { AppError } from '@/common/errors'

const BASE_URLS = {
  sandbox: 'https://sandbox.terminal.africa/v1',
  live: 'https://api.terminal.africa/v1',
} as const

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504])
const RETRYABLE_METHODS = new Set(['GET'])

export type TerminalEnvironment = keyof typeof BASE_URLS

export class TerminalNotConfiguredError extends AppError {
  constructor() {
    super('Shipping is not configured', 503, 'SHIPPING_NOT_CONFIGURED')
  }
}

export class TerminalApiError extends AppError {
  constructor(
    message: string,
    statusCode: number,
    code: string,
    public readonly upstreamStatus: number | null,
  ) {
    super(message, statusCode, code)
  }
}

export interface TerminalWallet {
  active: boolean
  amount: number
  currency: string
  name: string
  user: string
  created_at: string
  updated_at: string
}

interface TerminalEnvelope<T> {
  status: boolean
  message?: string
  data: T
}

export interface TerminalRequestOptions {
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  timeoutMs?: number
  idempotent?: boolean
}

export interface TerminalAddressInput {
  city: string
  state: string
  country: string
  zip?: string
}

export interface TerminalQuoteParcel {
  items: ReadonlyArray<{
    name: string
    description: string
    type: 'parcel'
    currency: string
    value: number
    quantity: number
    weight: number
    hs_code?: string
  }>
  description: string
  weight_unit: 'kg'
  packaging_id?: string
}

export interface TerminalQuoteRequest {
  pickup_address: TerminalAddressInput
  delivery_address: TerminalAddressInput
  parcel: TerminalQuoteParcel
  currency: string
}

export interface TerminalRemoteArea {
  status?: string
  collection_required?: boolean
  amount?: number
  currency?: string
  expires_at?: string
}

export interface TerminalRate {
  id?: string
  rate_id?: string
  amount: number
  currency: string
  carrier_name: string
  carrier_slug: string
  carrier_logo?: string
  carrier_rate_description?: string
  delivery_eta: number
  delivery_time?: string
  pickup_eta?: number
  pickup_time?: string
  includes_insurance?: boolean
  dropoff_required?: boolean
  metadata?: { remote_area?: TerminalRemoteArea }
}

export interface TerminalAddressRecord {
  address_id: string
}

export interface TerminalBookingAddress {
  first_name: string
  last_name: string
  email?: string
  phone: string
  line1: string
  line2?: string
  city: string
  state: string
  country: string
  zip?: string
  is_residential?: boolean
}

export interface TerminalParcelRecord {
  parcel_id: string
}

export interface TerminalShipmentRecord {
  shipment_id: string
  status?: string
  extras?: {
    tracking_number?: string
    tracking_url?: string
    carrier_tracking_url?: string
    shipping_label_url?: string
    commercial_invoice_url?: string
  }
}

export interface TerminalPackaging {
  id: string
  packaging_id: string
}

export interface TerminalState {
  name: string
  isoCode: string
  countryCode: string
}

export interface TerminalCity {
  name: string
  stateCode?: string
  countryCode: string
}

export interface TerminalAddressValidation {
  is_valid: boolean
  validation_results?: Record<string, boolean>
  validation_messages?: ReadonlyArray<{ code: string; field?: string; severity?: string; message: string }>
  suggestion_provided?: boolean
  suggested_address?: { line1?: string; city?: string; zip?: string; country?: string }
}

export interface TerminalClientOptions {
  apiKey: string
  environment: TerminalEnvironment
  timeoutMs: number
  maxRetries: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const backoffMs = (attempt: number) => Math.min(2000, 250 * 2 ** attempt) + Math.floor(Math.random() * 100)

function buildUrl(base: string, path: string, query?: TerminalRequestOptions['query']): string {
  const url = new URL(`${base}${path}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value))
  }
  return url.toString()
}

async function readEnvelope(response: Response): Promise<Partial<TerminalEnvelope<unknown>> | null> {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text) as Partial<TerminalEnvelope<unknown>>
  } catch {
    return null
  }
}

function upstreamError(status: number, message: string | undefined): TerminalApiError {
  if (status === 401) {
    return new TerminalApiError('Shipping provider rejected our credentials', 502, 'TERMINAL_AUTH_FAILED', status)
  }
  if (status === 402) {
    return new TerminalApiError('Terminal wallet balance is too low', 422, 'TERMINAL_INSUFFICIENT_BALANCE', status)
  }
  if (status === 409) {
    return new TerminalApiError(message || 'Shipping provider cannot do that in the current state', 409, 'TERMINAL_CONFLICT', status)
  }
  if (status === 400 || status === 404) {
    return new TerminalApiError(message || 'Shipping provider rejected the request', 422, 'TERMINAL_REJECTED', status)
  }
  return new TerminalApiError('Shipping provider is unavailable', 502, 'TERMINAL_UNAVAILABLE', status)
}

export function createTerminalClient(options: TerminalClientOptions) {
  const baseUrl = BASE_URLS[options.environment]
  const doFetch = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep

  async function request<T>(method: string, path: string, opts: TerminalRequestOptions = {}): Promise<T> {
    if (!options.apiKey) throw new TerminalNotConfiguredError()

    const retryable = RETRYABLE_METHODS.has(method) || opts.idempotent === true
    const maxAttempts = retryable ? options.maxRetries + 1 : 1
    const url = buildUrl(baseUrl, path, opts.query)

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const isLastAttempt = attempt === maxAttempts - 1
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? options.timeoutMs)

      try {
        const response = await doFetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            Accept: 'application/json',
            ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: controller.signal,
        })
        const envelope = await readEnvelope(response)

        if (!response.ok) {
          if (RETRYABLE_STATUSES.has(response.status) && !isLastAttempt) {
            await sleep(backoffMs(attempt))
            continue
          }
          throw upstreamError(response.status, envelope?.message)
        }

        if (!envelope || envelope.status === false) {
          throw new TerminalApiError(
            envelope?.message || 'Shipping provider returned an unexpected response',
            422,
            'TERMINAL_REJECTED',
            response.status,
          )
        }

        return envelope.data as T
      } catch (error) {
        if (error instanceof AppError) throw error
        const aborted = error instanceof Error && error.name === 'AbortError'
        if (!isLastAttempt) {
          await sleep(backoffMs(attempt))
          continue
        }
        throw new TerminalApiError(
          aborted ? 'Shipping provider timed out' : 'Shipping provider is unreachable',
          aborted ? 504 : 502,
          aborted ? 'TERMINAL_TIMEOUT' : 'TERMINAL_UNREACHABLE',
          null,
        )
      } finally {
        clearTimeout(timer)
      }
    }

    throw new TerminalApiError('Shipping provider is unreachable', 502, 'TERMINAL_UNREACHABLE', null)
  }

  return {
    request,
    getWalletBalance: () => request<TerminalWallet>('GET', '/users/wallet-balance'),
    createPackaging: (input: {
      name: string
      type: 'box' | 'envelope' | 'soft-packaging'
      length: number
      width: number
      height: number
      weight: number
    }) =>
      request<TerminalPackaging>('POST', '/packaging', {
        body: { ...input, size_unit: 'cm', weight_unit: 'kg' },
      }),
    getStates: (countryCode: string) =>
      request<TerminalState[]>('GET', '/states', { query: { country_code: countryCode } }),
    getCities: (countryCode: string, stateCode?: string) =>
      request<TerminalCity[]>('GET', '/cities', { query: { country_code: countryCode, state_code: stateCode } }),
    createAddress: (input: TerminalBookingAddress) =>
      request<TerminalAddressRecord>('POST', '/addresses', { body: input }),
    createParcel: (input: {
      packaging: string
      description: string
      weight_unit: 'kg'
      items: TerminalQuoteParcel['items']
    }) => request<TerminalParcelRecord>('POST', '/parcels', { body: input }),
    createShipment: (input: { address_from: string; address_to: string; parcel: string }) =>
      request<TerminalShipmentRecord>('POST', '/shipments', { body: input }),
    getRatesForShipment: (shipmentId: string, currency: string) =>
      request<TerminalRate[]>('GET', '/rates/shipment', { query: { shipment_id: shipmentId, currency } }),
    arrangePickup: (input: { rate_id: string; shipment_id: string; purchase_insurance?: boolean }) =>
      request<TerminalShipmentRecord>('POST', '/shipments/pickup', { body: input }),
    getShipment: (shipmentId: string) =>
      request<TerminalShipmentRecord>('GET', `/shipments/${encodeURIComponent(shipmentId)}`),
    cancelShipment: (shipmentId: string) =>
      request<TerminalShipmentRecord>('POST', '/shipments/cancel', { body: { shipment_id: shipmentId } }),
    quoteHubIssues: (shipmentId: string) =>
      request<{ quote?: { wallet_amount?: number; wallet_currency?: string } }>(
        'GET',
        `/shipments/${encodeURIComponent(shipmentId)}/hub-issues/quote`,
      ),
    approveHubIssues: (shipmentId: string) =>
      request<{ already?: boolean; state?: string }>('POST', `/shipments/${encodeURIComponent(shipmentId)}/hub-issues/approve`),
    declineHubIssues: (shipmentId: string, reason?: string) =>
      request<{ already?: boolean; state?: string }>('POST', `/shipments/${encodeURIComponent(shipmentId)}/hub-issues/decline`, {
        ...(reason ? { body: { reason } } : {}),
      }),
    createWebhook: (input: { name: string; active: boolean; events: readonly string[]; live: boolean; url: string }) =>
      request<{ webhook_id?: string; id?: string }>('POST', '/webhooks', { body: input }),
    getQuotes: (body: TerminalQuoteRequest) =>
      request<TerminalRate[]>('POST', '/rates/shipment/quotes', { body, idempotent: true }),
    getInsurancePremium: (input: { currency: string; parcel_value: number; insurance_type: 'local' | 'export' }) =>
      request<{ premium: number; currency: string }>('POST', '/insurance/premium', { body: input, idempotent: true }),
    validateAddress: (input: { city: string; state: string; country: string; line1: string; line2?: string; zip: string }) =>
      request<TerminalAddressValidation>('POST', '/addresses/validate', { body: input, idempotent: true }),
  }
}

export type TerminalClient = ReturnType<typeof createTerminalClient>
