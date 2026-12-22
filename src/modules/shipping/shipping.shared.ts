import { config } from '@/config'
import { RedisKeys, RedisTTL, redisDel, redisGetJson, redisSetJson, redisSetNx } from '@/modules/redis/redis.client'
import { getTerminalClient } from './clients/terminal.instance'
import { shippingPackagingRepository } from './repositories/shipping-packaging.repository'
import { createPackagingService } from './services/packaging.service'
import { createTerminalLocationService, type LocationCache } from './services/terminal-locations.service'

export const cache: LocationCache = {
  get: (key) => redisGetJson(key),
  set: (key, value, ttlSeconds) => redisSetJson(key, value, ttlSeconds),
}

type Terminal = ReturnType<typeof getTerminalClient>

export const terminal: { [K in keyof Terminal]: Terminal[K] } = new Proxy({} as Terminal, {
  get: (_target, property: string) => (...args: unknown[]) =>
    (getTerminalClient() as unknown as Record<string, (...a: unknown[]) => unknown>)[property]?.(...args),
})

export const locations = createTerminalLocationService({
  terminal,
  cache,
  keys: { states: RedisKeys.terminalStates, cities: RedisKeys.terminalCities },
  ttlSeconds: RedisTTL.terminalLocations,
})

export const packaging = createPackagingService({
  environment: config.terminal.environment,
  repository: shippingPackagingRepository,
  terminal,
  acquireLock: (bucketKey) => redisSetNx(RedisKeys.packagingLock(bucketKey), '1', RedisTTL.packagingLock),
  releaseLock: (bucketKey) => redisDel(RedisKeys.packagingLock(bucketKey)),
})
