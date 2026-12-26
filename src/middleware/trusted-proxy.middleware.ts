import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { NextFunction, Request, Response } from 'express'

export const PROXY_SECRET_HEADER = 'x-artsony-proxy-secret'
export const PROXY_CLIENT_IP_HEADER = 'x-artsony-client-ip'

const MIN_SECRET_LENGTH = 32

function secretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * The web app forwards its auth calls from a serverless function, so the
 * socket peer and X-Forwarded-For describe that function, not the visitor.
 * Per-IP rate limits would then put every visitor in one bucket.
 *
 * The forwarded client IP is honoured only when the request also carries the
 * shared secret. Anyone calling the API directly cannot supply it, so they
 * cannot choose the address they are rate-limited under.
 */
export function createTrustedProxyMiddleware(secret: string) {
  const enabled = secret.length >= MIN_SECRET_LENGTH

  if (secret && !enabled) {
    console.warn(`[trusted-proxy] AUTH_PROXY_SECRET is shorter than ${MIN_SECRET_LENGTH} characters; forwarded client IPs are ignored`)
  }

  return function trustedProxy(req: Request, _res: Response, next: NextFunction): void {
    const provided = req.headers[PROXY_SECRET_HEADER]
    const forwarded = req.headers[PROXY_CLIENT_IP_HEADER]

    if (enabled && secretMatches(provided, secret) && typeof forwarded === 'string') {
      const ip = forwarded.trim()
      if (isIP(ip) !== 0) {
        Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true })
      }
    }

    delete req.headers[PROXY_SECRET_HEADER]
    delete req.headers[PROXY_CLIENT_IP_HEADER]
    next()
  }
}
