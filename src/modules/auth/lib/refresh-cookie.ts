import type { CookieOptions } from 'express'
import { config } from '@/config'

export const REFRESH_COOKIE = 'artsony_rt'

function baseOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: config.cookie.secure,
    sameSite: config.cookie.sameSite,
    path: '/api/auth',
    ...(config.cookie.domain ? { domain: config.cookie.domain } : {}),
  }
}

export function refreshCookieOptions(): CookieOptions {
  return { ...baseOptions(), maxAge: config.jwt.refreshTokenTtl * 1000 }
}

// Must carry the same attributes the cookie was set with, or the browser keeps it.
export function clearRefreshCookieOptions(): CookieOptions {
  return baseOptions()
}
