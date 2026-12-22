import { supabase, assertNoError } from '@/config/database'

export type WebhookEventStatus = 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'FAILED'

export interface StoredWebhookEvent {
  id: string
  event: string
  shipmentRef: string | null
  payload: { event: string; event_id?: string; data: Record<string, any> }
  status: WebhookEventStatus
}

const UNIQUE_VIOLATION = '23505'

function toStored(row: Record<string, any>): StoredWebhookEvent {
  return {
    id: row['id'],
    event: row['event'],
    shipmentRef: row['shipment_ref'] ?? null,
    payload: row['payload'],
    status: row['status'],
  }
}

export const terminalWebhookEventRepository = {
  async insertIfNew(input: {
    dedupeKey: string
    event: string
    shipmentRef: string | null
    payload: unknown
  }): Promise<{ id: string; duplicate: boolean; status: WebhookEventStatus }> {
    const inserted = await (supabase() as any)
      .from('terminal_webhook_events')
      .insert({
        dedupe_key: input.dedupeKey,
        event: input.event,
        shipment_ref: input.shipmentRef,
        payload: input.payload,
      })
      .select('id, status')
      .single()

    if (!inserted.error) {
      return { id: inserted.data.id as string, duplicate: false, status: inserted.data.status as WebhookEventStatus }
    }
    if (inserted.error.code !== UNIQUE_VIOLATION) assertNoError(inserted, 'terminalWebhook.insertIfNew')

    const existing = await (supabase() as any)
      .from('terminal_webhook_events')
      .select('id, status')
      .eq('dedupe_key', input.dedupeKey)
      .single()
    assertNoError(existing, 'terminalWebhook.insertIfNew.existing')
    return { id: existing.data.id as string, duplicate: true, status: existing.data.status as WebhookEventStatus }
  },

  async findById(id: string): Promise<StoredWebhookEvent | undefined> {
    const result = await (supabase() as any).from('terminal_webhook_events').select('*').eq('id', id).maybeSingle()
    assertNoError(result, 'terminalWebhook.findById')
    return result.data ? toStored(result.data) : undefined
  },

  async listForShipment(shipmentRef: string, limit: number): Promise<Array<StoredWebhookEvent & { outcome: string | null; receivedAt: string }>> {
    const result = await (supabase() as any)
      .from('terminal_webhook_events')
      .select('*')
      .eq('shipment_ref', shipmentRef)
      .order('received_at', { ascending: false })
      .limit(limit)
    assertNoError(result, 'terminalWebhook.listForShipment')
    return ((result.data ?? []) as Array<Record<string, any>>).map((row) => ({
      ...toStored(row),
      outcome: row['outcome'] ?? null,
      receivedAt: row['received_at'],
    }))
  },

  async markSettled(id: string, status: 'PROCESSED' | 'IGNORED', outcome: string): Promise<void> {
    const result = await (supabase() as any)
      .from('terminal_webhook_events')
      .update({ status, outcome, error: null, processed_at: new Date().toISOString() })
      .eq('id', id)
    assertNoError(result, 'terminalWebhook.markSettled')
  },

  async markFailed(id: string, attempts: number, error: string): Promise<void> {
    const result = await (supabase() as any)
      .from('terminal_webhook_events')
      .update({ status: 'FAILED', attempts, error: error.slice(0, 500) })
      .eq('id', id)
    assertNoError(result, 'terminalWebhook.markFailed')
  },
}
