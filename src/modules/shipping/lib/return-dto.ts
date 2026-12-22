import { returnWindowEndsAt } from './return-policy'
import type { ReturnRecord } from '../repositories/order-return.repository'

export function toReturnDto(record: ReturnRecord, options: { admin?: boolean } = {}) {
  return {
    id: record.id,
    order_id: record.orderId,
    order_item_id: record.orderItemId,
    physical_id: record.orderItemPhysicalId,
    status: record.status,
    reason_code: record.reasonCode,
    reason_text: record.reasonText,
    admin_notes: record.adminNotes,
    window_ends_at: returnWindowEndsAt(record.deliveredAt).toISOString(),
    carrier_name: record.carrierName,
    return_shipping_cost: record.returnShippingCost,
    currency: record.currency,
    tracking_number: record.trackingNumber,
    tracking_url: record.trackingUrl,
    label_url: record.labelUrl,
    buyer_refund_amount: record.buyerRefundAmount,
    refunded_at: record.refundedAt?.toISOString() ?? null,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    ...(options.admin
      ? {
          buyer_id: record.buyerId,
          seller_id: record.sellerId,
          reviewed_by: record.reviewedBy,
          reviewed_at: record.reviewedAt?.toISOString() ?? null,
          attempts: record.attempts,
          last_error: record.lastError,
          last_error_code: record.lastErrorCode,
          seller_reversal_amount: record.sellerReversalAmount,
          terminal_shipment_id: record.terminalShipmentId,
        }
      : {}),
  }
}
