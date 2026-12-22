import { supabase, assertNoError } from '@/config/database'

export type AdjustmentKind = 'RECONCILIATION' | 'HUB_ISSUE'

export interface AdjustmentRecord {
  id: string
  shipmentId: string
  kind: AdjustmentKind
  event: string
  reference: string
  amount: number
  currency: string
  details: Record<string, unknown>
  chargedToSellerAt: Date | null
  chargedToSellerAmount: number | null
  createdAt: Date
}

const UNIQUE_VIOLATION = '23505'

function toRecord(row: Record<string, any>): AdjustmentRecord {
  return {
    id: row['id'],
    shipmentId: row['shipment_id'],
    kind: row['kind'],
    event: row['event'],
    reference: row['reference'],
    amount: Number(row['amount']),
    currency: row['currency'],
    details: row['details'] ?? {},
    chargedToSellerAt: row['charged_to_seller_at'] ? new Date(row['charged_to_seller_at']) : null,
    chargedToSellerAmount: row['charged_to_seller_amount'] != null ? Number(row['charged_to_seller_amount']) : null,
    createdAt: new Date(row['created_at']),
  }
}

export const shipmentAdjustmentRepository = {
  async record(input: {
    shipmentId: string
    kind: AdjustmentKind
    event: string
    reference: string
    amount: number
    currency: string
    details: Record<string, unknown>
  }): Promise<{ created: boolean }> {
    const result = await (supabase() as any).from('order_shipment_adjustments').insert({
      shipment_id: input.shipmentId,
      kind: input.kind,
      event: input.event,
      reference: input.reference,
      amount: input.amount,
      currency: input.currency,
      details: input.details,
    })
    if (result.error?.code === UNIQUE_VIOLATION) return { created: false }
    assertNoError(result, 'shipmentAdjustment.record')
    return { created: true }
  },

  async findById(id: string): Promise<AdjustmentRecord | undefined> {
    const result = await (supabase() as any).from('order_shipment_adjustments').select('*').eq('id', id).maybeSingle()
    assertNoError(result, 'shipmentAdjustment.findById')
    return result.data ? toRecord(result.data) : undefined
  },

  async listForShipment(shipmentId: string): Promise<AdjustmentRecord[]> {
    const result = await (supabase() as any)
      .from('order_shipment_adjustments')
      .select('*')
      .eq('shipment_id', shipmentId)
      .order('created_at', { ascending: false })
    assertNoError(result, 'shipmentAdjustment.listForShipment')
    return ((result.data ?? []) as Array<Record<string, any>>).map(toRecord)
  },

  async claimSellerCharge(id: string, amountUsd: number): Promise<boolean> {
    const result = await (supabase() as any)
      .from('order_shipment_adjustments')
      .update({ charged_to_seller_at: new Date().toISOString(), charged_to_seller_amount: amountUsd })
      .eq('id', id)
      .is('charged_to_seller_at', null)
      .select('id')
    assertNoError(result, 'shipmentAdjustment.claimSellerCharge')
    return ((result.data ?? []) as unknown[]).length > 0
  },

  async releaseSellerCharge(id: string): Promise<void> {
    const result = await (supabase() as any)
      .from('order_shipment_adjustments')
      .update({ charged_to_seller_at: null, charged_to_seller_amount: null })
      .eq('id', id)
    assertNoError(result, 'shipmentAdjustment.releaseSellerCharge')
  },
}
