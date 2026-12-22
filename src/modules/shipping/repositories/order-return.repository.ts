import { supabase, assertNoError } from '@/config/database'
import type { ReturnReasonCode } from '../lib/return-policy'
import type { TerminalRefs } from './order-shipment.repository'

export type ReturnStatus =
  | 'REQUESTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'BOOKING'
  | 'BOOKING_FAILED'
  | 'BOOKED'
  | 'IN_TRANSIT'
  | 'RECEIVED'
  | 'REFUNDED'
  | 'CANCELLED'

export interface ReturnRecord {
  id: string
  orderItemPhysicalId: string
  orderItemId: string
  orderId: string
  buyerId: string
  sellerId: string
  reasonCode: ReturnReasonCode
  reasonText: string
  status: ReturnStatus
  deliveredAt: Date
  reviewedBy: string | null
  reviewedAt: Date | null
  adminNotes: string | null
  currency: string
  carrierName: string | null
  carrierSlug: string | null
  returnShippingCost: number | null
  terminalShipmentId: string | null
  terminalRateId: string | null
  terminalRefs: TerminalRefs
  trackingNumber: string | null
  trackingUrl: string | null
  labelUrl: string | null
  attempts: number
  lastError: string | null
  lastErrorCode: string | null
  buyerRefundAmount: number | null
  sellerReversalAmount: number | null
  refundedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface ReturnPatch {
  status?: ReturnStatus
  reviewedBy?: string
  reviewedAt?: Date
  adminNotes?: string | null
  carrierName?: string
  carrierSlug?: string
  returnShippingCost?: number
  terminalShipmentId?: string
  terminalRateId?: string
  terminalRefs?: TerminalRefs
  trackingNumber?: string | null
  trackingUrl?: string | null
  labelUrl?: string | null
  lastError?: string | null
  lastErrorCode?: string | null
}

const UNIQUE_VIOLATION = '23505'

const toDate = (value: unknown) => (value ? new Date(value as string) : null)
const toNumber = (value: unknown) => (value != null ? Number(value) : null)

function toRecord(row: Record<string, any>): ReturnRecord {
  return {
    id: row['id'],
    orderItemPhysicalId: row['order_item_physical_id'],
    orderItemId: row['order_item_id'],
    orderId: row['order_id'],
    buyerId: row['buyer_id'],
    sellerId: row['seller_id'],
    reasonCode: row['reason_code'],
    reasonText: row['reason_text'],
    status: row['status'],
    deliveredAt: new Date(row['delivered_at']),
    reviewedBy: row['reviewed_by'] ?? null,
    reviewedAt: toDate(row['reviewed_at']),
    adminNotes: row['admin_notes'] ?? null,
    currency: row['currency'],
    carrierName: row['carrier_name'] ?? null,
    carrierSlug: row['carrier_slug'] ?? null,
    returnShippingCost: toNumber(row['return_shipping_cost']),
    terminalShipmentId: row['terminal_shipment_id'] ?? null,
    terminalRateId: row['terminal_rate_id'] ?? null,
    terminalRefs: (row['terminal_refs'] ?? {}) as TerminalRefs,
    trackingNumber: row['tracking_number'] ?? null,
    trackingUrl: row['tracking_url'] ?? null,
    labelUrl: row['label_url'] ?? null,
    attempts: Number(row['attempts'] ?? 0),
    lastError: row['last_error'] ?? null,
    lastErrorCode: row['last_error_code'] ?? null,
    buyerRefundAmount: toNumber(row['buyer_refund_amount']),
    sellerReversalAmount: toNumber(row['seller_reversal_amount']),
    refundedAt: toDate(row['refunded_at']),
    createdAt: new Date(row['created_at']),
    updatedAt: new Date(row['updated_at']),
  }
}

export const orderReturnRepository = {
  async create(input: {
    orderItemPhysicalId: string
    orderItemId: string
    orderId: string
    buyerId: string
    sellerId: string
    reasonCode: ReturnReasonCode
    reasonText: string
    deliveredAt: Date
  }): Promise<{ created: ReturnRecord | null }> {
    const result = await (supabase() as any)
      .from('order_returns')
      .insert({
        order_item_physical_id: input.orderItemPhysicalId,
        order_item_id: input.orderItemId,
        order_id: input.orderId,
        buyer_id: input.buyerId,
        seller_id: input.sellerId,
        reason_code: input.reasonCode,
        reason_text: input.reasonText,
        delivered_at: input.deliveredAt.toISOString(),
      })
      .select('*')
      .single()
    if (result.error?.code === UNIQUE_VIOLATION) return { created: null }
    assertNoError(result, 'orderReturn.create')
    return { created: toRecord(result.data) }
  },

  async findById(id: string): Promise<ReturnRecord | undefined> {
    const result = await (supabase() as any).from('order_returns').select('*').eq('id', id).maybeSingle()
    assertNoError(result, 'orderReturn.findById')
    return result.data ? toRecord(result.data) : undefined
  },

  async findByTerminalShipmentId(ref: string): Promise<ReturnRecord | undefined> {
    const result = await (supabase() as any).from('order_returns').select('*').eq('terminal_shipment_id', ref).maybeSingle()
    assertNoError(result, 'orderReturn.findByTerminalShipmentId')
    return result.data ? toRecord(result.data) : undefined
  },

  async findActiveForItem(physicalId: string): Promise<ReturnRecord | undefined> {
    const result = await (supabase() as any)
      .from('order_returns')
      .select('*')
      .eq('order_item_physical_id', physicalId)
      .neq('status', 'CANCELLED')
      .maybeSingle()
    assertNoError(result, 'orderReturn.findActiveForItem')
    return result.data ? toRecord(result.data) : undefined
  },

  async listForBuyer(buyerId: string): Promise<ReturnRecord[]> {
    const result = await (supabase() as any)
      .from('order_returns')
      .select('*')
      .eq('buyer_id', buyerId)
      .order('created_at', { ascending: false })
    assertNoError(result, 'orderReturn.listForBuyer')
    return ((result.data ?? []) as Array<Record<string, any>>).map(toRecord)
  },

  async list(filter: { status?: ReturnStatus; page: number; limit: number }): Promise<{ rows: ReturnRecord[]; total: number }> {
    let query = (supabase() as any).from('order_returns').select('*', { count: 'exact' })
    if (filter.status) query = query.eq('status', filter.status)
    const from = (filter.page - 1) * filter.limit
    const result = await query.order('created_at', { ascending: false }).range(from, from + filter.limit - 1)
    assertNoError(result, 'orderReturn.list')
    return { rows: ((result.data ?? []) as Array<Record<string, any>>).map(toRecord), total: result.count ?? 0 }
  },

  async claimForBooking(id: string): Promise<ReturnRecord | undefined> {
    const result = await (supabase() as any).rpc('claim_return_booking', { p_return_id: id })
    assertNoError(result, 'orderReturn.claimForBooking')
    const rows = (result.data ?? []) as Array<Record<string, any>>
    return rows[0] ? toRecord(rows[0]) : undefined
  },

  async transition(id: string, from: readonly ReturnStatus[], patch: ReturnPatch & { status: ReturnStatus }): Promise<boolean> {
    const result = await (supabase() as any)
      .from('order_returns')
      .update(toPayload(patch))
      .eq('id', id)
      .in('status', [...from])
      .select('id')
    assertNoError(result, 'orderReturn.transition')
    return ((result.data ?? []) as unknown[]).length > 0
  },

  async update(id: string, patch: ReturnPatch): Promise<void> {
    const result = await (supabase() as any).from('order_returns').update(toPayload(patch)).eq('id', id)
    assertNoError(result, 'orderReturn.update')
  },

  async claimRefund(id: string, amounts: { buyerRefund: number; sellerReversal: number }): Promise<boolean> {
    const result = await (supabase() as any)
      .from('order_returns')
      .update({
        status: 'REFUNDED',
        buyer_refund_amount: amounts.buyerRefund,
        seller_reversal_amount: amounts.sellerReversal,
        refunded_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('status', 'RECEIVED')
      .is('refunded_at', null)
      .select('id')
    assertNoError(result, 'orderReturn.claimRefund')
    return ((result.data ?? []) as unknown[]).length > 0
  },

  async releaseRefund(id: string): Promise<void> {
    const result = await (supabase() as any)
      .from('order_returns')
      .update({
        status: 'RECEIVED',
        buyer_refund_amount: null,
        seller_reversal_amount: null,
        refunded_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
    assertNoError(result, 'orderReturn.releaseRefund')
  },
}

function toPayload(patch: ReturnPatch): Record<string, unknown> {
  const payload: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (patch.status !== undefined) payload['status'] = patch.status
  if (patch.reviewedBy !== undefined) payload['reviewed_by'] = patch.reviewedBy
  if (patch.reviewedAt !== undefined) payload['reviewed_at'] = patch.reviewedAt.toISOString()
  if (patch.adminNotes !== undefined) payload['admin_notes'] = patch.adminNotes
  if (patch.carrierName !== undefined) payload['carrier_name'] = patch.carrierName
  if (patch.carrierSlug !== undefined) payload['carrier_slug'] = patch.carrierSlug
  if (patch.returnShippingCost !== undefined) payload['return_shipping_cost'] = patch.returnShippingCost
  if (patch.terminalShipmentId !== undefined) payload['terminal_shipment_id'] = patch.terminalShipmentId
  if (patch.terminalRateId !== undefined) payload['terminal_rate_id'] = patch.terminalRateId
  if (patch.terminalRefs !== undefined) payload['terminal_refs'] = patch.terminalRefs
  if (patch.trackingNumber !== undefined) payload['tracking_number'] = patch.trackingNumber
  if (patch.trackingUrl !== undefined) payload['tracking_url'] = patch.trackingUrl
  if (patch.labelUrl !== undefined) payload['label_url'] = patch.labelUrl
  if (patch.lastError !== undefined) payload['last_error'] = patch.lastError
  if (patch.lastErrorCode !== undefined) payload['last_error_code'] = patch.lastErrorCode
  return payload
}
