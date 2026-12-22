import {
  createTerminalClient,
  TerminalApiError,
  TerminalNotConfiguredError,
} from '../../src/modules/shipping/clients/terminal.client'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const wallet = { active: true, amount: 65000, currency: 'NGN', name: 'w', user: 'u', created_at: '', updated_at: '' }

function build(fetchImpl: jest.Mock, overrides: Partial<Parameters<typeof createTerminalClient>[0]> = {}) {
  return createTerminalClient({
    apiKey: 'sk_test_abc',
    environment: 'sandbox',
    timeoutMs: 1000,
    maxRetries: 2,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep: async () => undefined,
    ...overrides,
  })
}

describe('terminal client', () => {
  it('sends a bearer token to the sandbox base url and unwraps data', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { status: true, message: 'ok', data: wallet }))
    const result = await build(fetchImpl).getWalletBalance()

    expect(result.amount).toBe(65000)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://sandbox.terminal.africa/v1/users/wallet-balance')
    expect(init.headers.Authorization).toBe('Bearer sk_test_abc')
  })

  it('uses the live base url for live environment', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { status: true, data: wallet }))
    await build(fetchImpl, { environment: 'live' }).getWalletBalance()
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.terminal.africa/v1/users/wallet-balance')
  })

  it('throws when no api key is configured', async () => {
    const fetchImpl = jest.fn()
    await expect(build(fetchImpl, { apiKey: '' }).getWalletBalance()).rejects.toBeInstanceOf(
      TerminalNotConfiguredError,
    )
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('retries GET requests on 503 and then succeeds', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(json(503, { message: 'down' }))
      .mockResolvedValueOnce(json(200, { status: true, data: wallet }))
    await expect(build(fetchImpl).getWalletBalance()).resolves.toMatchObject({ currency: 'NGN' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('gives up after maxRetries and reports unavailable', async () => {
    const fetchImpl = jest.fn().mockImplementation(() => Promise.resolve(json(502, {})))
    await expect(build(fetchImpl).getWalletBalance()).rejects.toMatchObject({ code: 'TERMINAL_UNAVAILABLE' })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('never retries non-GET requests', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(503, {}))
    await expect(build(fetchImpl).request('POST', '/shipments/pickup', { body: { a: 1 } })).rejects.toBeInstanceOf(
      TerminalApiError,
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not retry network failures on POST', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('socket hang up'))
    await expect(build(fetchImpl).request('POST', '/x', { body: {} })).rejects.toMatchObject({
      code: 'TERMINAL_UNREACHABLE',
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('maps 401 without leaking the key', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(401, { message: 'bad key sk_test_abc' }))
    const error = await build(fetchImpl).getWalletBalance().catch((e: TerminalApiError) => e)
    expect(error).toMatchObject({ code: 'TERMINAL_AUTH_FAILED', statusCode: 502, upstreamStatus: 401 })
    expect((error as Error).message).not.toContain('sk_test_abc')
  })

  it('surfaces the provider message for 400 responses', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(400, { status: false, message: 'Invalid zip' }))
    await expect(build(fetchImpl).request('POST', '/addresses', { body: {} })).rejects.toMatchObject({
      code: 'TERMINAL_REJECTED',
      statusCode: 422,
      message: 'Invalid zip',
    })
  })

  it('treats status:false on a 200 as a rejection', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { status: false, message: 'No rates' }))
    await expect(build(fetchImpl).request('GET', '/rates')).rejects.toMatchObject({ message: 'No rates' })
  })

  it('treats an empty body on success as an unexpected response', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('', { status: 200 }))
    await expect(build(fetchImpl).request('GET', '/x')).rejects.toMatchObject({ code: 'TERMINAL_REJECTED' })
  })

  it('reports timeouts', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const fetchImpl = jest.fn().mockRejectedValue(abortError)
    await expect(build(fetchImpl, { maxRetries: 0 }).getWalletBalance()).rejects.toMatchObject({
      code: 'TERMINAL_TIMEOUT',
      statusCode: 504,
    })
  })

  it('serialises query params and skips undefined', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { status: true, data: [] }))
    await build(fetchImpl).request('GET', '/rates/shipment/SH-1', { query: { currency: 'USD', cursor: undefined } })
    expect(fetchImpl.mock.calls[0][0]).toBe('https://sandbox.terminal.africa/v1/rates/shipment/SH-1?currency=USD')
  })
})
