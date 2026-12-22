import type { AdjustmentRecord } from '../repositories/shipment-adjustment.repository'
import type { ShipmentItemRow, ShipmentRecord } from '../repositories/order-shipment.repository'

const ATTENTION_STATUSES: ReadonlySet<string> = new Set(['NEEDS_ADDRESS_FIX', 'AWAITING_FUNDING', 'FAILED'])
const REFUND_ELIGIBLE_STATUSES: ReadonlySet<string> = new Set(['CANCELLED', 'FAILED'])

export function toAdminShipment(shipment: ShipmentRecord, items?: readonly ShipmentItemRow[]) {
  const deliveryFailed = items?.some((item) => item.timelineStatus === 'DELIVERY_FAILED') ?? false

  return {
    id: shipment.id,
    order_id: shipment.orderId,
    seller_id: shipment.sellerId,
    status: shipment.status,
    needs_attention: ATTENTION_STATUSES.has(shipment.status),
    tier: shipment.tier,
    carrier_name: shipment.carrierName,
    currency: shipment.currency,
    quoted_rate: shipment.rateAmount,
    insurance_fee: shipment.insuranceFee,
    shipping_total: shipment.shippingTotal,
    booked_amount: shipment.bookedAmount,
    terminal_shipment_id: shipment.terminalShipmentId,
    tracking_number: shipment.trackingNumber,
    tracking_url: shipment.trackingUrl,
    label_url: shipment.labelUrl,
    attempts: shipment.attempts,
    last_error: shipment.lastError,
    last_error_code: shipment.lastErrorCode,
    shipping_refunded_at: shipment.shippingRefundedAt?.toISOString() ?? null,
    shipping_refund_amount: shipment.shippingTotalRefunded,
    shipping_refund_due:
      !shipment.shippingRefundedAt && (REFUND_ELIGIBLE_STATUSES.has(shipment.status) || deliveryFailed),
    cancelled_at: shipment.cancelledAt?.toISOString() ?? null,
    created_at: shipment.createdAt.toISOString(),
    updated_at: shipment.updatedAt.toISOString(),
  }
}

export function toAdminAdjustment(adjustment: AdjustmentRecord) {
  return {
    id: adjustment.id,
    kind: adjustment.kind,
    event: adjustment.event,
    amount: adjustment.amount,
    currency: adjustment.currency,
    details: adjustment.details,
    charged_to_seller_at: adjustment.chargedToSellerAt?.toISOString() ?? null,
    charged_to_seller_amount: adjustment.chargedToSellerAmount,
    created_at: adjustment.createdAt.toISOString(),
  }
}
