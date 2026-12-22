import { supabase, assertNoError } from '@/config/database'
import type { ShippingTier } from '../shipping.constants'

export type ShipmentStatus =
  | 'PENDING_BOOKING'
  | 'BOOKING'
  | 'BOOKED'
  | 'NEEDS_ADDRESS_FIX'
  | 'AWAITING_FUNDING'
  | 'FAILED'
  | 'CANCELLED'

export interface TerminalRefs {
  fromAddressId?: string
  toAddressId?: string
  parcelId?: string
}

export interface ShipmentRecord {
  id: string
  orderId: string
  sellerId: string
  tier: ShippingTier
  carrierName: string
  carrierSlug: string
  currency: string
  rateAmount: number
  insuranceFee: number
  shippingTotal: number
  deliveryEtaDays: number
  insured: boolean
  parcel: unknown
  origin: { countryCode: string; state: string; city: string; postalCode?: string }
  destination: { countryCode: string; state: string; city: string; postalCode?: string }
  status: ShipmentStatus
  terminalShipmentId: string | null
  terminalRateId: string | null
  terminalRefs: TerminalRefs
  trackingNumber: string | null
  trackingUrl: string | null
  labelUrl: string | null
  bookedAmount: number | null
  attempts: number
  lastError: string | null
  lastErrorCode: string | null
  cancelledAt: Date | null
  shippingTotalRefunded: number | null
  shippingRefundedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface ShipmentPatch {
  status?: ShipmentStatus
  terminalShipmentId?: string
  terminalRateId?: string
  terminalRefs?: TerminalRefs
  trackingNumber?: string | null
  trackingUrl?: string | null
  labelUrl?: string | null
  bookedAmount?: number
  bookedAt?: Date
  lastError?: string | null
  lastErrorCode?: string | null
  deliveredAt?: Date
  proofOfDeliveryUrl?: string | null
  cancelledAt?: Date
}

export interface ShipmentItemRow {
  physicalId: string
  orderItemId: string
  artworkId: string
  quantity: number
  timelineStatus: string
}

function toRecord(row: Record<string, any>): ShipmentRecord {
  return {
    id: row['id'],
    orderId: row['order_id'],
    sellerId: row['seller_id'],
    tier: row['tier'],
    carrierName: row['carrier_name'],
    carrierSlug: row['carrier_slug'],
    currency: row['currency'],
    rateAmount: Number(row['rate_amount']),
    insuranceFee: Number(row['insurance_fee']),
    shippingTotal: Number(row['shipping_total']),
    deliveryEtaDays: Number(row['delivery_eta_days']),
    insured: Boolean(row['insured']),
    parcel: row['parcel'],
    origin: row['origin'],
    destination: row['destination'],
    status: row['status'],
    terminalShipmentId: row['terminal_shipment_id'] ?? null,
    terminalRateId: row['terminal_rate_id'] ?? null,
    terminalRefs: (row['terminal_refs'] ?? {}) as TerminalRefs,
    trackingNumber: row['tracking_number'] ?? null,
    trackingUrl: row['tracking_url'] ?? null,
    labelUrl: row['label_url'] ?? null,
    bookedAmount: row['booked_amount'] != null ? Number(row['booked_amount']) : null,
    attempts: Number(row['attempts'] ?? 0),
    lastError: row['last_error'] ?? null,
    lastErrorCode: row['last_error_code'] ?? null,
    cancelledAt: row['cancelled_at'] ? new Date(row['cancelled_at']) : null,
    shippingTotalRefunded: row['shipping_refund_amount'] != null ? Number(row['shipping_refund_amount']) : null,
    shippingRefundedAt: row['shipping_refunded_at'] ? new Date(row['shipping_refunded_at']) : null,
    createdAt: new Date(row['created_at']),
    updatedAt: new Date(row['updated_at']),
  }
}

export interface OrderShipmentRef {
  id: string
  shippingTotal: number
}

export const orderShipmentRepository = {
  async findByOrderAndSeller(orderId: string, sellerId: string): Promise<OrderShipmentRef | undefined> {
    const result = await (supabase() as any)
      .from('order_shipments')
      .select('id, shipping_total')
      .eq('order_id', orderId)
      .eq('seller_id', sellerId)
      .maybeSingle()

    assertNoError(result, 'orderShipment.findByOrderAndSeller')
    if (!result.data) return undefined
    return { id: result.data.id as string, shippingTotal: Number(result.data.shipping_total) }
  },

  async findById(id: string): Promise<ShipmentRecord | undefined> {
    const result = await (supabase() as any).from('order_shipments').select('*').eq('id', id).maybeSingle()
    assertNoError(result, 'orderShipment.findById')
    return result.data ? toRecord(result.data) : undefined
  },

  async findByTerminalShipmentId(terminalShipmentId: string): Promise<ShipmentRecord | undefined> {
    const result = await (supabase() as any)
      .from('order_shipments')
      .select('*')
      .eq('terminal_shipment_id', terminalShipmentId)
      .maybeSingle()
    assertNoError(result, 'orderShipment.findByTerminalShipmentId')
    return result.data ? toRecord(result.data) : undefined
  },

  async findByOrderItemId(orderItemId: string): Promise<ShipmentRecord | undefined> {
    const physical = await (supabase() as any)
      .from('order_item_physical')
      .select('shipment_id')
      .eq('order_item_id', orderItemId)
      .maybeSingle()
    assertNoError(physical, 'orderShipment.findByOrderItemId.physical')
    const shipmentId = physical.data?.shipment_id as string | null | undefined
    return shipmentId ? this.findById(shipmentId) : undefined
  },

  async claimForBooking(id: string): Promise<ShipmentRecord | undefined> {
    const result = await (supabase() as any).rpc('claim_shipment_booking', { p_shipment_id: id })
    assertNoError(result, 'orderShipment.claimForBooking')
    const rows = (result.data ?? []) as Array<Record<string, any>>
    return rows[0] ? toRecord(rows[0]) : undefined
  },

  async update(id: string, patch: ShipmentPatch): Promise<void> {
    const payload: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (patch.status !== undefined) payload['status'] = patch.status
    if (patch.terminalShipmentId !== undefined) payload['terminal_shipment_id'] = patch.terminalShipmentId
    if (patch.terminalRateId !== undefined) payload['terminal_rate_id'] = patch.terminalRateId
    if (patch.terminalRefs !== undefined) payload['terminal_refs'] = patch.terminalRefs
    if (patch.trackingNumber !== undefined) payload['tracking_number'] = patch.trackingNumber
    if (patch.trackingUrl !== undefined) payload['tracking_url'] = patch.trackingUrl
    if (patch.labelUrl !== undefined) payload['label_url'] = patch.labelUrl
    if (patch.bookedAmount !== undefined) payload['booked_amount'] = patch.bookedAmount
    if (patch.bookedAt !== undefined) payload['booked_at'] = patch.bookedAt.toISOString()
    if (patch.lastError !== undefined) payload['last_error'] = patch.lastError
    if (patch.lastErrorCode !== undefined) payload['last_error_code'] = patch.lastErrorCode
    if (patch.deliveredAt !== undefined) payload['delivered_at'] = patch.deliveredAt.toISOString()
    if (patch.proofOfDeliveryUrl !== undefined) payload['proof_of_delivery_url'] = patch.proofOfDeliveryUrl
    if (patch.cancelledAt !== undefined) payload['cancelled_at'] = patch.cancelledAt.toISOString()

    const result = await (supabase() as any).from('order_shipments').update(payload).eq('id', id)
    assertNoError(result, 'orderShipment.update')
  },

  async claimShippingRefund(id: string, amount: number): Promise<boolean> {
    const result = await (supabase() as any)
      .from('order_shipments')
      .update({ shipping_refunded_at: new Date().toISOString(), shipping_refund_amount: amount })
      .eq('id', id)
      .is('shipping_refunded_at', null)
      .select('id')
    assertNoError(result, 'orderShipment.claimShippingRefund')
    return ((result.data ?? []) as unknown[]).length > 0
  },

  async releaseShippingRefund(id: string): Promise<void> {
    const result = await (supabase() as any)
      .from('order_shipments')
      .update({ shipping_refunded_at: null, shipping_refund_amount: null })
      .eq('id', id)
    assertNoError(result, 'orderShipment.releaseShippingRefund')
  },

  async list(filter: { status?: ShipmentStatus; attentionOnly?: boolean; search?: string; page: number; limit: number }): Promise<{ rows: ShipmentRecord[]; total: number }> {
    let query = (supabase() as any).from('order_shipments').select('*', { count: 'exact' })
    if (filter.status) query = query.eq('status', filter.status)
    if (filter.attentionOnly) query = query.in('status', ['NEEDS_ADDRESS_FIX', 'AWAITING_FUNDING', 'FAILED'])
    if (filter.search) {
      const term = filter.search.replace(/[%,()]/g, '')
      query = query.or(`tracking_number.ilike.%${term}%,terminal_shipment_id.ilike.%${term}%`)
    }
    const from = (filter.page - 1) * filter.limit
    const result = await query.order('updated_at', { ascending: false }).range(from, from + filter.limit - 1)
    assertNoError(result, 'orderShipment.list')
    return { rows: ((result.data ?? []) as Array<Record<string, any>>).map(toRecord), total: result.count ?? 0 }
  },

  async listItems(orderId: string, sellerId: string): Promise<ShipmentItemRow[]> {
    const result = await (supabase() as any)
      .from('order_item_physical')
      .select('id, order_item_id, timeline_status, order_items!inner(seller_id, artwork_id, quantity)')
      .eq('order_id', orderId)
      .eq('order_items.seller_id', sellerId)
    assertNoError(result, 'orderShipment.listItems')

    return ((result.data ?? []) as Array<Record<string, any>>).map((row) => {
      const item = Array.isArray(row['order_items']) ? row['order_items'][0] : row['order_items']
      return {
        physicalId: row['id'],
        orderItemId: row['order_item_id'],
        artworkId: item?.artwork_id,
        quantity: Number(item?.quantity ?? 1),
        timelineStatus: row['timeline_status'],
      }
    })
  },
}
