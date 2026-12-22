import { supabase } from '@/config/database'
import type { ShippingAddressSnapshot } from '@/common/types/commerce.types'
import { userRepository } from '@/modules/auth/repositories/user.repository'
import { physicalOrderRepository } from '@/modules/order/repositories/physical-order.repository'
import { sellerRepository } from '@/modules/seller/repositories/seller.repository'
import { TIER_SERVICE_TYPE } from './lib/booking-rules'
import { orderShipmentRepository } from './repositories/order-shipment.repository'
import {
  createShipmentBookingService,
  type BookingContext,
  type BookingDeps,
} from './services/shipment-booking.service'
import { alertAdmins, sendShippingNotifications } from './shipping.notifications'
import { locations, packaging, terminal } from './shipping.shared'

async function loadContext(orderId: string): Promise<BookingContext> {
  const { data, error } = await (supabase() as any)
    .from('orders')
    .select('buyer_id, shipping_address')
    .eq('id', orderId)
    .maybeSingle()
  if (error) throw new Error(`[shipmentBooking] ${error.message}`)
  if (!data?.shipping_address) throw new Error(`[shipmentBooking] Order ${orderId} has no delivery address`)

  const [buyer, orderNumber] = await Promise.all([
    userRepository.findById(data.buyer_id as string),
    physicalOrderRepository.getOrderNumber(orderId),
  ])
  return {
    buyerId: data.buyer_id as string,
    buyerEmail: buyer?.email ?? null,
    shippingAddress: data.shipping_address as ShippingAddressSnapshot,
    orderNumber,
  }
}

const fulfilment: BookingDeps['fulfilment'] = {
  async markBooked(items, shipment, details) {
    const eta = new Date(Date.now() + details.estimatedDeliveryDays * 86_400_000).toISOString().slice(0, 10)

    for (const item of items) {
      await physicalOrderRepository.updateCourierInfo(item.physicalId, {
        courier_name: details.carrierName,
        courier_service_type: TIER_SERVICE_TYPE[shipment.tier],
        estimated_delivery_date: eta,
        pickup_address: details.pickupAddress,
        ...(details.trackingNumber ? { tracking_id: details.trackingNumber } : {}),
        ...(details.trackingUrl ? { tracking_url: details.trackingUrl } : {}),
      })
      if (item.timelineStatus === 'AWAITING_PICKUP_ACTIVE') continue
      await physicalOrderRepository.transitionStatus({
        physicalId: item.physicalId,
        newStatus: 'AWAITING_PICKUP_ACTIVE',
        isPending: false,
        actorId: null,
        actorRole: 'system',
        notes: `Pickup booked with ${details.carrierName}`,
        metadata: { carrier: details.carrierName, tracking_number: details.trackingNumber, shipment_id: shipment.id },
      })
    }
  },
}

const notifier: BookingDeps['notifier'] = {
  async booked(shipment, context, details) {
    const reference = context.orderNumber ?? shipment.orderId
    await sendShippingNotifications(
      [context.buyerId, shipment.sellerId],
      'order_activated',
      `Order ${reference} pickup is booked with ${details.carrierName}.`,
      shipment.orderId,
      { order_id: shipment.orderId, order_number: context.orderNumber, tracking_number: details.trackingNumber },
    )
  },
  async needsAttention(shipment, kind, code, message) {
    await alertAdmins(
      shipment.orderId,
      shipment.id,
      `Shipment for order ${shipment.orderId} needs attention (${code}): ${message}`,
      { kind, code },
    )
  },
}

export const shipmentBookingService = createShipmentBookingService({
  shipments: {
    claim: (id) => orderShipmentRepository.claimForBooking(id),
    findById: (id) => orderShipmentRepository.findById(id),
    update: (id, patch) => orderShipmentRepository.update(id, patch),
    listItems: (orderId, sellerId) => orderShipmentRepository.listItems(orderId, sellerId),
  },
  loadContext,
  loadSeller: (sellerId) => sellerRepository.findByUserId(sellerId),
  packaging,
  locations,
  terminal,
  fulfilment,
  notifier,
})
