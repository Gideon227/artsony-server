import { AppError } from '@/common/errors'
import type { BuiltParcel } from '../lib/parcel-builder'
import type { PackagingRecord } from '../repositories/shipping-packaging.repository'
import type { TerminalClient, TerminalEnvironment } from '../clients/terminal.client'

export interface PackagingDeps {
  environment: TerminalEnvironment
  repository: {
    findByBucket(bucketKey: string, environment: TerminalEnvironment): Promise<PackagingRecord | undefined>
    insert(input: {
      bucketKey: string
      environment: TerminalEnvironment
      lengthCm: number
      widthCm: number
      heightCm: number
      weightKg: number
      terminalId: string
      terminalPackagingId: string
    }): Promise<void>
  }
  terminal: Pick<TerminalClient, 'createPackaging'>
  acquireLock(bucketKey: string): Promise<boolean>
  releaseLock(bucketKey: string): Promise<void>
  sleep?(ms: number): Promise<void>
}

const LOCK_POLL_ATTEMPTS = 4
const LOCK_POLL_MS = 250

export function createPackagingService(deps: PackagingDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  async function create(parcel: BuiltParcel): Promise<string> {
    const { box, bucketKey, packagingWeightKg } = parcel
    const created = await deps.terminal.createPackaging({
      name: `Artsony ${box.lengthCm}x${box.widthCm}x${box.heightCm}`,
      type: 'box',
      length: box.lengthCm,
      width: box.widthCm,
      height: box.heightCm,
      weight: packagingWeightKg,
    })
    if (!created.packaging_id) {
      throw new AppError('Shipping provider returned an unexpected response', 502, 'TERMINAL_UNEXPECTED_RESPONSE')
    }
    await deps.repository.insert({
      bucketKey,
      environment: deps.environment,
      lengthCm: box.lengthCm,
      widthCm: box.widthCm,
      heightCm: box.heightCm,
      weightKg: packagingWeightKg,
      terminalId: created.id,
      terminalPackagingId: created.packaging_id,
    })
    return created.packaging_id
  }

  return {
    async ensure(parcel: BuiltParcel): Promise<string> {
      const existing = await deps.repository.findByBucket(parcel.bucketKey, deps.environment)
      if (existing) return existing.terminalPackagingId

      if (await deps.acquireLock(parcel.bucketKey)) {
        try {
          const raced = await deps.repository.findByBucket(parcel.bucketKey, deps.environment)
          return raced ? raced.terminalPackagingId : await create(parcel)
        } finally {
          await deps.releaseLock(parcel.bucketKey)
        }
      }

      for (let attempt = 0; attempt < LOCK_POLL_ATTEMPTS; attempt++) {
        await sleep(LOCK_POLL_MS)
        const found = await deps.repository.findByBucket(parcel.bucketKey, deps.environment)
        if (found) return found.terminalPackagingId
      }
      return create(parcel)
    },
  }
}
