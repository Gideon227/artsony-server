import { supabase, assertNoError } from '@/config/database'
import type { TerminalEnvironment } from '../clients/terminal.client'

export interface PackagingRecord {
  bucketKey: string
  terminalId: string
  terminalPackagingId: string
}

interface PackagingRow {
  bucket_key: string
  terminal_id: string
  terminal_packaging_id: string
}

const toRecord = (row: PackagingRow): PackagingRecord => ({
  bucketKey: row.bucket_key,
  terminalId: row.terminal_id,
  terminalPackagingId: row.terminal_packaging_id,
})

export const shippingPackagingRepository = {
  async findByBucket(bucketKey: string, environment: TerminalEnvironment): Promise<PackagingRecord | undefined> {
    const result = await (supabase() as any)
      .from('shipping_packaging')
      .select('bucket_key, terminal_id, terminal_packaging_id')
      .eq('bucket_key', bucketKey)
      .eq('environment', environment)
      .maybeSingle()

    assertNoError(result, 'shippingPackaging.findByBucket')
    return result.data ? toRecord(result.data as PackagingRow) : undefined
  },

  async insert(input: {
    bucketKey: string
    environment: TerminalEnvironment
    lengthCm: number
    widthCm: number
    heightCm: number
    weightKg: number
    terminalId: string
    terminalPackagingId: string
  }): Promise<void> {
    const result = await (supabase() as any).from('shipping_packaging').upsert(
      {
        bucket_key: input.bucketKey,
        environment: input.environment,
        length_cm: input.lengthCm,
        width_cm: input.widthCm,
        height_cm: input.heightCm,
        weight_kg: input.weightKg,
        terminal_id: input.terminalId,
        terminal_packaging_id: input.terminalPackagingId,
      },
      { onConflict: 'bucket_key,environment', ignoreDuplicates: true },
    )
    assertNoError(result, 'shippingPackaging.insert')
  },
}
