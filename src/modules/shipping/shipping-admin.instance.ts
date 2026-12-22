import { config } from '@/config'
import { supabase } from '@/config/database'
import { orderRepository } from '@/modules/order/repositories/order.repository'
import { physicalOrderRepository } from '@/modules/order/repositories/physical-order.repository'
import { RedisKeys, RedisTTL } from '@/modules/redis/redis.client'
import { enqueueShipmentBooking } from './jobs/shipment-booking.job'
import { orderShipmentRepository } from './repositories/order-shipment.repository'
import { shipmentAdjustmentRepository } from './repositories/shipment-adjustment.repository'
import { createShipmentAdjustmentService } from './services/shipment-adjustment.service'
import { createShippingRefundService } from './services/shipping-refund.service'
import { createWalletMonitorService } from './services/wallet-monitor.service'
import { alertAdminsGeneral, sendShippingNotifications } from './shipping.notifications'
import { cache, terminal } from './shipping.shared'

async function loadOrder(orderId: string): Promise<{ buyerId: string; orderNumber: string | null }> {
  const { data, error } = await (supabase() as any).from('orders').select('buyer_id').eq('id', orderId).maybeSingle()
  if (error || !data) throw new Error(`[shippingAdmin] Order ${orderId} not found`)
  return { buyerId: data.buyer_id as string, orderNumber: await physicalOrderRepository.getOrderNumber(orderId) }
}

export const shippingRefundService = createShippingRefundService({
  shipments: orderShipmentRepository,
  loadOrder,
  wallet: {
    balanceOf: (userId) => orderRepository.getWalletBalance(userId),
    credit: async ({ userId, orderId, amount, balanceAfter, description }) => {
      await orderRepository.appendWalletLedgerEntry({
        user_id: userId,
        transaction_id: null,
        order_id: orderId,
        type: 'CREDIT',
        category: 'REFUND',
        hold_status: 'AVAILABLE',
        amount,
        balance_after: balanceAfter,
        description,
      })
    },
  },
  notifyBuyer: (buyerId, orderId, body) =>
    sendShippingNotifications([buyerId], 'shipment_updates', body, orderId, { order_id: orderId }),
})

export const shipmentAdjustmentService = createShipmentAdjustmentService({
  adjustments: shipmentAdjustmentRepository,
  shipments: orderShipmentRepository,
  wallet: {
    balanceOf: (userId) => orderRepository.getWalletBalance(userId),
    debit: async ({ userId, orderId, amount, balanceAfter, description }) => {
      await orderRepository.appendWalletLedgerEntry({
        user_id: userId,
        transaction_id: null,
        order_id: orderId,
        type: 'DEBIT',
        category: 'ADJUSTMENT',
        hold_status: 'AVAILABLE',
        amount,
        balance_after: balanceAfter,
        description,
      })
    },
  },
})

export const walletMonitorService = createWalletMonitorService({
  terminal,
  cache,
  keys: { alert: RedisKeys.shippingWalletAlert, lastBalance: RedisKeys.shippingWalletLastBalance },
  ttl: { alert: RedisTTL.shippingWalletAlert, lastBalance: RedisTTL.shippingWalletLastBalance },
  lowBalanceThreshold: config.terminal.walletLowBalance,
  awaitingFunding: async (limit) => (await orderShipmentRepository.list({ status: 'AWAITING_FUNDING', page: 1, limit })).rows,
  requeue: enqueueShipmentBooking,
  alertAdmins: alertAdminsGeneral,
})
