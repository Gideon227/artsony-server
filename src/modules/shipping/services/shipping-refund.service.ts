import { AppError, NotFoundError, ValidationError } from '@/common/errors'
import type { ShipmentItemRow, ShipmentRecord } from '../repositories/order-shipment.repository'

export interface RefundDeps {
  shipments: {
    findById(id: string): Promise<ShipmentRecord | undefined>
    listItems(orderId: string, sellerId: string): Promise<ShipmentItemRow[]>
    claimShippingRefund(id: string, amount: number): Promise<boolean>
    releaseShippingRefund(id: string): Promise<void>
  }
  loadOrder(orderId: string): Promise<{ buyerId: string; orderNumber: string | null }>
  wallet: {
    balanceOf(userId: string): Promise<number>
    credit(input: { userId: string; orderId: string; amount: number; balanceAfter: number; description: string }): Promise<void>
  }
  notifyBuyer(buyerId: string, orderId: string, body: string): Promise<void>
}

const REFUNDABLE_SHIPMENT_STATES: ReadonlySet<string> = new Set(['CANCELLED', 'FAILED'])
const round2 = (value: number) => Math.round(value * 100) / 100

export function createShippingRefundService(deps: RefundDeps) {
  return {
    async refundShipping(input: { shipmentId: string; amount?: number; reason: string }): Promise<{ refunded: number; buyerId: string }> {
      const shipment = await deps.shipments.findById(input.shipmentId)
      if (!shipment) throw new NotFoundError('Shipment')

      if (shipment.shippingRefundedAt) {
        throw new AppError('Shipping for this shipment was already refunded', 409, 'SHIPPING_ALREADY_REFUNDED')
      }

      const items = await deps.shipments.listItems(shipment.orderId, shipment.sellerId)
      const refundable =
        REFUNDABLE_SHIPMENT_STATES.has(shipment.status) || items.some((item) => item.timelineStatus === 'DELIVERY_FAILED')
      if (!refundable) {
        throw new AppError(
          'Shipping can only be refunded for cancelled or failed shipments, or after a failed delivery',
          409,
          'SHIPPING_NOT_REFUNDABLE',
        )
      }

      const amount = round2(input.amount ?? shipment.shippingTotal)
      if (!(amount > 0) || amount > shipment.shippingTotal) {
        throw new ValidationError('Validation failed', {
          amount: `Refund must be between 0.01 and ${shipment.shippingTotal}`,
        })
      }

      if (!(await deps.shipments.claimShippingRefund(shipment.id, amount))) {
        throw new AppError('Shipping for this shipment was already refunded', 409, 'SHIPPING_ALREADY_REFUNDED')
      }

      const order = await deps.loadOrder(shipment.orderId)
      try {
        const balance = await deps.wallet.balanceOf(order.buyerId)
        await deps.wallet.credit({
          userId: order.buyerId,
          orderId: shipment.orderId,
          amount,
          balanceAfter: round2(balance + amount),
          description: `Shipping refund for order ${order.orderNumber ?? shipment.orderId}: ${input.reason}`.slice(0, 250),
        })
      } catch (error) {
        await deps.shipments.releaseShippingRefund(shipment.id).catch(() => undefined)
        throw error
      }

      await deps
        .notifyBuyer(order.buyerId, shipment.orderId, `You were refunded ${amount} ${shipment.currency} for shipping on order ${order.orderNumber ?? shipment.orderId}.`)
        .catch(() => undefined)
      return { refunded: amount, buyerId: order.buyerId }
    },
  }
}
