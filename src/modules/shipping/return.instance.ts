import type { ShippingAddressSnapshot } from '@/common/types/commerce.types'
import { supabase } from '@/config/database'
import { userRepository } from '@/modules/auth/repositories/user.repository'
import { orderRepository } from '@/modules/order/repositories/order.repository'
import { physicalOrderRepository } from '@/modules/order/repositories/physical-order.repository'
import { sellerRepository } from '@/modules/seller/repositories/seller.repository'
import { enqueueReturnBooking } from './jobs/return-booking.job'
import type { BuiltParcel } from './lib/parcel-builder'
import { orderReturnRepository } from './repositories/order-return.repository'
import { orderShipmentRepository } from './repositories/order-shipment.repository'
import { createReturnBookingService } from './services/return-booking.service'
import { createReturnService, type ReturnableItem } from './services/return.service'
import { alertAdmins, sendShippingNotifications } from './shipping.notifications'
import { locations, packaging, terminal } from './shipping.shared'

const ITEM_SELECT =
  'id, order_item_id, order_id, timeline_status, delivered_at, refund_status, order_items!inner(seller_id, line_total, quantity, artwork_id), orders!inner(buyer_id, shipping_address)'

type ItemRow = {
  row: Record<string, any>
  item: ReturnableItem
  artworkId: string
  quantity: number
  shippingAddress: ShippingAddressSnapshot | null
}

const one = <T>(value: T | T[]): T => (Array.isArray(value) ? (value[0] as T) : value)

async function loadItemRow(physicalId: string): Promise<ItemRow | undefined> {
  const { data, error } = await (supabase() as any).from('order_item_physical').select(ITEM_SELECT).eq('id', physicalId).maybeSingle()
  if (error) throw new Error(`[returns] ${error.message}`)
  if (!data) return undefined

  const orderItem = one<Record<string, any>>(data.order_items)
  const order = one<Record<string, any>>(data.orders)
  return {
    row: data,
    artworkId: orderItem['artwork_id'],
    quantity: Number(orderItem['quantity'] ?? 1),
    shippingAddress: (order['shipping_address'] ?? null) as ShippingAddressSnapshot | null,
    item: {
      physicalId: data.id,
      orderItemId: data.order_item_id,
      orderId: data.order_id,
      buyerId: order['buyer_id'],
      sellerId: orderItem['seller_id'],
      timelineStatus: data.timeline_status,
      deliveredAt: data.delivered_at ? new Date(data.delivered_at) : null,
      refundStatus: data.refund_status,
      lineTotal: Number(orderItem['line_total']),
    },
  }
}

export const returnService = createReturnService({
  returns: orderReturnRepository,
  loadItem: async (physicalId) => (await loadItemRow(physicalId))?.item,
  enqueueBooking: enqueueReturnBooking,
  wallet: {
    balanceOf: (userId) => orderRepository.getWalletBalance(userId),
    credit: async ({ userId, orderId, orderItemId, amount, balanceAfter, description }) => {
      await orderRepository.appendWalletLedgerEntry({
        user_id: userId,
        transaction_id: null,
        order_id: orderId,
        order_item_id: orderItemId,
        type: 'CREDIT',
        category: 'REFUND',
        hold_status: 'AVAILABLE',
        amount,
        balance_after: balanceAfter,
        description,
      })
    },
    debit: async ({ userId, orderId, orderItemId, amount, balanceAfter, description }) => {
      await orderRepository.appendWalletLedgerEntry({
        user_id: userId,
        transaction_id: null,
        order_id: orderId,
        order_item_id: orderItemId,
        type: 'DEBIT',
        category: 'ADJUSTMENT',
        hold_status: 'AVAILABLE',
        amount,
        balance_after: balanceAfter,
        description,
      })
    },
  },
  markItemRefunded: async (physicalId, amount) => {
    await physicalOrderRepository.updateRefundState(physicalId, {
      refund_status: 'COMPLETED',
      refund_amount: amount,
      refund_completed_at: new Date(),
    })
  },
  notify: (recipientIds, orderId, body, metadata) =>
    sendShippingNotifications(recipientIds, 'shipment_updates', body, orderId, { order_id: orderId, ...(metadata ?? {}) }),
  alertAdmins: (orderId, returnId, body, metadata) => alertAdmins(orderId, returnId, body, metadata ?? {}),
  now: () => new Date(),
})

export const returnBookingService = createReturnBookingService({
  returns: {
    claim: (id) => orderReturnRepository.claimForBooking(id),
    findById: (id) => orderReturnRepository.findById(id),
    update: (id, patch) => orderReturnRepository.update(id, patch),
  },
  loadContext: async (record) => {
    const loaded = await loadItemRow(record.orderItemPhysicalId)
    if (!loaded?.shippingAddress) throw new Error(`[returns] Return ${record.id} has no delivery address on its order`)

    const [buyer, shipment, orderNumber] = await Promise.all([
      userRepository.findById(record.buyerId),
      orderShipmentRepository.findByOrderItemId(record.orderItemId),
      physicalOrderRepository.getOrderNumber(record.orderId),
    ])
    return {
      buyerEmail: buyer?.email ?? null,
      shippingAddress: loaded.shippingAddress,
      artworkId: loaded.artworkId,
      quantity: loaded.quantity,
      originalParcel: (shipment?.parcel as BuiltParcel | undefined) ?? null,
      orderNumber,
    }
  },
  loadSeller: (sellerId) => sellerRepository.findByUserId(sellerId),
  packaging,
  locations,
  terminal,
  notifier: {
    booked: async (record, trackingNumber) => {
      await sendShippingNotifications(
        [record.buyerId],
        'shipment_updates',
        `Your return pickup is booked.${trackingNumber ? ` Tracking: ${trackingNumber}.` : ''} Keep the item packed and ready for the carrier.`,
        record.orderId,
        { order_id: record.orderId, return_id: record.id },
      )
    },
    needsAttention: (record, code, message) =>
      alertAdmins(record.orderId, record.id, `Return ${record.id} could not be booked (${code}): ${message}`, { return_id: record.id, code }),
  },
})
