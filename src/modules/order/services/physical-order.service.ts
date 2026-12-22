import type { NotificationEvent } from '@/common/constants/notification-event'
import { orderShipmentRepository } from '@/modules/shipping/repositories/order-shipment.repository'
import { allocateShippingCost } from '@/modules/shipping/lib/shipping-allocation'
import { requestShipmentBooking } from '@/modules/shipping/jobs/shipment-booking.job'
import { requestShipmentCancellation } from '@/modules/shipping/jobs/shipment-cancel.job'
import { isPendingStatus, stepsTo, type CarrierTarget } from '@/modules/shipping/lib/timeline-path'
import { getRedis } from '@/modules/redis/redis.client'
import { physicalOrderRepository } from '../repositories/physical-order.repository'
import { invoiceService, receiptService } from './invoice.service'
import {
  scheduleConfirmationTimeout,
  cancelConfirmationTimeout,
} from '../jobs/order-confirmation-timeout.job'
import {
  PHYSICAL_TRANSITIONS,
  BUYER_ARTIST_CANCELLABLE_STATES,
  PLATFORM_SERVICE_FEE_RATE,
  ARTIST_PENDING_STATUSES,
} from '@/common/types/commerce.types'
import type {
  TimelineStatus,
  CourierServiceType,
  OrderItemPhysical,
  OrderTimelineEvent,
  DeliveryProof,
  RefundRequest,
  OrderInvoice,
  OrderReceipt,
  OrderItem,
  OrderItemPhysicalListEntry,
  PhysicalOrderFilters,
  BuyerOrderView,
  ArtistOrderView,
} from '@/common/types/commerce.types'
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
  ConflictError,
} from '@/common/errors'
import { orderRepository } from '../repositories/order.repository'
import { orderActivationRepository } from '../repositories/order-activation.repository'
import { REQUIRED_PACKAGING_PHOTOS } from '@/common/types/order-activation.types'
import { generateTrackingNumber } from '../utils/activation'
import { config } from '@/config'

// ── Redis distributed lock ────────────────────────────────────────────────────

async function acquireLock(key: string, ttlSeconds = 10): Promise<boolean> {
  const redis  = getRedis()
  const result = await redis.set(key, '1', 'EX', ttlSeconds, 'NX')
  return result === 'OK'
}

async function releaseLock(key: string): Promise<void> {
  await getRedis().del(key)
}

// ── Notification helper ───────────────────────────────────────────────────────
// Uses the real notificationService.create() signature:
//   recipientId, actorId, type, entityId, entityType, data

async function notify(input: {
  recipientIds: string[]
  type:         string
  event?:       NotificationEvent
  body:         string
  metadata:     Record<string, unknown>
  orderId?:     string
}): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore — dynamic import resolved at runtime via moduleNameMapper
    const { notificationService } = await import('@/modules/messaging/services/notification.service')
    await Promise.all(
      input.recipientIds.map(id =>
        notificationService.create({
          recipientId:  id,
          actorId:      null,
          type:         input.type as any,
          ...(input.event && { event: input.event }),
          entityId:     input.orderId ?? null,
          entityType:   'order',
          data:         { body: input.body, ...input.metadata },
        }),
      ),
    )
  } catch (err) {
    console.error('[physicalOrderService] notification failed:', err)
  }
}

// ── Role guard ────────────────────────────────────────────────────────────────

function assertRole(
  actualRole: string,
  allowedRoles: Array<'USER' | 'ARTIST' | 'ADMIN'>,
): void {
  if (!allowedRoles.includes(actualRole as any)) {
    throw new ForbiddenError('Insufficient permissions for this operation')
  }
}

// ── Transition guard ──────────────────────────────────────────────────────────

function assertValidTransition(
  currentStatus: TimelineStatus,
  nextStatus: TimelineStatus,
): void {
  const allowed = PHYSICAL_TRANSITIONS[currentStatus] ?? []
  if (!allowed.includes(nextStatus)) {
    throw new ValidationError(
      `Invalid transition: cannot move from ${currentStatus} to ${nextStatus}`,
    )
  }
}

// ── Supabase direct reads (avoid circular import from database config) ─────────

async function getOrderBuyerIdDirect(orderId: string): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dynamic import resolved at runtime; path verified in tests
  const { supabase } = await import('@/config/database')
  const result = await (supabase() as any)
    .from('orders')
    .select('buyer_id')
    .eq('id', orderId)
    .single()
  return (result.data?.['buyer_id'] as string | null) ?? null
}

async function assignTrackingNumber(physicalId: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateTrackingNumber()
    if (await orderActivationRepository.trackingIdExists(candidate)) continue
    await physicalOrderRepository.updateCourierInfo(physicalId, { tracking_id: candidate })
    return
  }
  throw new Error('[physicalOrderService] could not generate a unique tracking number')
}

async function getOrderItemSellerIdDirect(orderItemId: string): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dynamic import resolved at runtime; path verified in tests
  const { supabase } = await import('@/config/database')
  const result = await (supabase() as any)
    .from('order_items')
    .select('seller_id')
    .eq('id', orderItemId)
    .single()
  return (result.data?.['seller_id'] as string | null) ?? null
}

// ── Service ───────────────────────────────────────────────────────────────────

export const physicalOrderService = {

  // ── initPhysicalPipeline ───────────────────────────────────────────────────
  // Called by order.service.ts after payment confirmed for PHYSICAL items.
  // Grouped per seller so each artist gets their own pipeline row set.
  // NOTE: order.service.ts invokes this once per distinct seller on a
  // multi-artist order. The receipt (one per order, not per seller) is
  // guarded with a Redis NX lock so only the first caller generates it.

  async initPhysicalPipeline(input: {
    orderId:     string
    buyerId:     string
    sellerId:    string
    items:       Array<{ orderItemId: string; lineTotal?: number }>
    generatedBy: string
  }): Promise<void> {
    const orderNumber = await physicalOrderRepository.assignOrderNumber(input.orderId)

    // Linking items to the buyer-paid shipment is best effort: the rows must
    // still be created for a confirmed payment, and the shipment can always be
    // found again by (order, seller).
    const shipment = await orderShipmentRepository
      .findByOrderAndSeller(input.orderId, input.sellerId)
      .catch((err: unknown) => {
        console.error('[initPhysicalPipeline] Failed to load shipment', err)
        return undefined
      })
    const shippingShare = shipment
      ? allocateShippingCost(
          input.items.map(i => ({ id: i.orderItemId, lineTotal: i.lineTotal ?? 0 })),
          shipment.shippingTotal,
        )
      : null

    const created = await physicalOrderRepository.createPhysicalItems(
      input.items.map(i => ({
        order_item_id: i.orderItemId,
        order_id:      input.orderId,
        ...(shipment && shippingShare
          ? { shipment_id: shipment.id, shipping_cost: shippingShare.get(i.orderItemId) ?? 0 }
          : {}),
      })),
    )

    await Promise.all(
      created.map(p => scheduleConfirmationTimeout(p.id, input.orderId)),
    )

    const meta = { order_id: input.orderId, order_number: orderNumber }

    await notify({
      recipientIds: [input.buyerId],
      type:         'order_update',
      body:         `Your order ${orderNumber} has been placed and is awaiting artist confirmation.`,
      metadata:     meta,
      orderId:      input.orderId,
    })

    await notify({
      recipientIds: [input.sellerId],
      type:         'order_update',
      event:        'new_order',
      body:         `You have a new order ${orderNumber}. Please confirm within 14 days.`,
      metadata:     meta,
      orderId:      input.orderId,
    })

    physicalOrderService
      .generateInvoice({
        orderId:     input.orderId,
        orderNumber,
        buyerId:     input.buyerId,
        sellerId:    input.sellerId,
        generatedBy: input.generatedBy,
        trigger:     'order_created',
      })
      .catch(err => console.error('[physicalOrderService] initial invoice failed:', err))

    // Receipt is one-per-order, not one-per-seller. Use a short-lived NX
    // lock so concurrent seller-group calls don't race to generate duplicate
    // PDFs (the repository layer is also idempotent, but the lock avoids
    // wasted PDFKit + Cloudinary work).
    const receiptLockKey = `order:receipt:lock:${input.orderId}`
    const shouldGenerate = await acquireLock(receiptLockKey, 30)
    if (shouldGenerate) {
      physicalOrderService
        .generateReceipt({
          orderId:     input.orderId,
          orderNumber,
          buyerId:     input.buyerId,
          generatedBy: input.generatedBy,
        })
        .catch(err => console.error('[physicalOrderService] receipt generation failed:', err))
    }
  },

  // ── artistConfirm ──────────────────────────────────────────────────────────

  async artistConfirm(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ARTIST', 'ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    if (input.actorRole === 'ARTIST') {
      const sellerId = await getOrderItemSellerIdDirect(physical.order_item_id)
      if (sellerId !== input.actorId) throw new ForbiddenError('You are not the seller of this item')

      const photos = await orderActivationRepository.countPackagingProofs(physical.id)
      if (photos < REQUIRED_PACKAGING_PHOTOS) {
        throw new ConflictError('Upload your packaging photos to activate this order')
      }
    }

    assertValidTransition(physical.timeline_status, 'AWAITING_CONFIRMATION_ACTIVE')

    await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'AWAITING_CONFIRMATION_ACTIVE',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  input.actorRole === 'ADMIN' ? 'admin' : 'artist',
      notes:      'Artist confirmed the order',
      metadata:   {},
    })

    await cancelConfirmationTimeout(physical.id)

    const { physical: awaiting } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'AWAITING_PICKUP',
      isPending:  true,
      actorId:    input.actorId,
      actorRole:  input.actorRole === 'ADMIN' ? 'admin' : 'artist',
      notes:      'Awaiting admin to assign courier and activate pickup',
      metadata:   {},
    })

    if (!physical.tracking_id && !physical.shipment_id) await assignTrackingNumber(physical.id)

    const shipmentSellerId = await getOrderItemSellerIdDirect(physical.order_item_id)
    if (shipmentSellerId) {
      await requestShipmentBooking(physical.order_id, shipmentSellerId).catch((err: unknown) => {
        console.error('[artistConfirm] Failed to queue shipment booking', err)
      })
    }

    const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const buyerId     = await getOrderBuyerIdDirect(physical.order_id)

    if (buyerId) {
      await notify({
        recipientIds: [buyerId],
        type:         'order_update',
        event:        'order_activated',
        body:         `Order ${orderNumber ?? physical.order_id} confirmed by the artist and is awaiting pickup.`,
        metadata:     { order_id: physical.order_id, order_number: orderNumber },
        orderId:      physical.order_id,
      })
    }

    return awaiting
  },

  // ── adminActivatePickup ────────────────────────────────────────────────────

  async adminActivatePickup(input: {
    physicalId:              string
    actorId:                 string
    actorRole:               string
    courier_name:            string
    courier_service_type:    CourierServiceType
    shipping_cost:           number
    pickup_address:          string
    estimated_delivery_date?: string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, 'AWAITING_PICKUP_ACTIVE')

    // The buyer's shipping payment is already allocated to the item when the
    // order has a shipment, so a manual activation must not overwrite it.
    const courierPatch: Parameters<typeof physicalOrderRepository.updateCourierInfo>[1] = {
      courier_name:         input.courier_name,
      courier_service_type: input.courier_service_type,
      pickup_address:       input.pickup_address,
      ...(physical.shipment_id ? {} : { shipping_cost: input.shipping_cost }),
    }
    if (input.estimated_delivery_date !== undefined) {
      courierPatch.estimated_delivery_date = input.estimated_delivery_date
    }
    await physicalOrderRepository.updateCourierInfo(physical.id, courierPatch)

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'AWAITING_PICKUP_ACTIVE',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      `Pickup activated. Courier: ${input.courier_name} (${input.courier_service_type})`,
      metadata:   {
        courier_name:         input.courier_name,
        courier_service_type: input.courier_service_type,
        shipping_cost:        input.shipping_cost,
      },
    })

    const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const [buyerId, sellerId] = await Promise.all([
      getOrderBuyerIdDirect(physical.order_id),
      getOrderItemSellerIdDirect(physical.order_item_id),
    ])

    const recipientIds = [buyerId, sellerId].filter((id): id is string => id !== null)
    await notify({
      recipientIds,
      type:     'order_update',
      event:    'order_activated',
      body:     `Order ${orderNumber ?? physical.order_id} pickup scheduled with ${input.courier_name}.`,
      metadata: { order_id: physical.order_id, order_number: orderNumber },
      orderId:  physical.order_id,
    })

    return updated
  },

  // ── adminMarkPickedUp ──────────────────────────────────────────────────────

  async adminMarkPickedUp(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    notes?:     string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])
    return this._adminSimpleTransition({
      physicalId:  input.physicalId,
      actorId:     input.actorId,
      newStatus:   'PICKED_UP_ACTIVE',
      eventNotes:  input.notes ?? 'Package picked up by courier',
    })
  },

  // ── adminMarkInTransit ─────────────────────────────────────────────────────

  async adminMarkInTransit(input: {
    physicalId:   string
    actorId:      string
    actorRole:    string
    tracking_id?: string
    notes?:       string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, 'IN_TRANSIT_ACTIVE')

    if (input.tracking_id !== undefined) {
      await physicalOrderRepository.updateCourierInfo(physical.id, { tracking_id: input.tracking_id })
    }

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'IN_TRANSIT_ACTIVE',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.notes ?? 'Package is now in transit',
      metadata:   input.tracking_id !== undefined ? { tracking_id: input.tracking_id } : {},
    })

    const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const buyerId     = await getOrderBuyerIdDirect(physical.order_id)

    if (buyerId) {
      await notify({
        recipientIds: [buyerId],
        type:         'order_update',
        event:        'shipment_updates',
        body:         `Order ${orderNumber ?? physical.order_id} is on its way.${input.tracking_id ? ` Tracking: ${input.tracking_id}` : ''}`,
        metadata:     { order_id: physical.order_id, order_number: orderNumber },
        orderId:      physical.order_id,
      })
    }

    return updated
  },

  // ── adminMarkOutForDelivery ────────────────────────────────────────────────

  async adminMarkOutForDelivery(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    notes?:     string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, 'OUT_FOR_DELIVERY_ACTIVE')

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'OUT_FOR_DELIVERY_ACTIVE',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.notes ?? 'Package is out for delivery',
      metadata:   {},
    })

    const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const buyerId     = await getOrderBuyerIdDirect(physical.order_id)

    if (buyerId) {
      await notify({
        recipientIds: [buyerId],
        type:         'order_update',
        event:        'shipment_updates',
        body:         `Order ${orderNumber ?? physical.order_id} is out for delivery today!`,
        metadata:     { order_id: physical.order_id, order_number: orderNumber },
        orderId:      physical.order_id,
      })
    }

    return updated
  },

  // ── adminMarkDelivered ─────────────────────────────────────────────────────

  async adminMarkDelivered(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    notes?:     string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, 'DELIVERED')

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'DELIVERED',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.notes ?? 'Package delivered successfully',
      metadata:   {},
    })

    // Move this item's sale credit out of PENDING_DELIVERY and into a
    // time-boxed hold — it becomes withdrawable once the hold period
    // elapses (see get_artist_balance_summary / config.wallet.holdPeriodDays).
    // Never blocks the delivery confirmation itself.
    try {
      await orderRepository.transitionDeliveryHold(
        physical.order_item_id,
        config.wallet.holdPeriodDays
      )
    } catch (err) {
      console.error('[physicalOrderService] transitionDeliveryHold failed:', err)
    }

    const orderNumber     = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const [buyerId, sellerId] = await Promise.all([
      getOrderBuyerIdDirect(physical.order_id),
      getOrderItemSellerIdDirect(physical.order_item_id),
    ])

    const recipientIds = [buyerId, sellerId].filter((id): id is string => id !== null)
    await notify({
      recipientIds,
      type:     'order_update',
      event:    'order_delivered',
      body:     `Order ${orderNumber ?? physical.order_id} has been delivered successfully.`,
      metadata: { order_id: physical.order_id, order_number: orderNumber },
      orderId:  physical.order_id,
    })

    return updated
  },

  // ── adminMarkDeliveryFailed ────────────────────────────────────────────────

  async adminMarkDeliveryFailed(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    notes:      string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, 'DELIVERY_FAILED')

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'DELIVERY_FAILED',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.notes,
      metadata:   {},
    })

    const orderNumber     = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const [buyerId, sellerId, adminIds] = await Promise.all([
      getOrderBuyerIdDirect(physical.order_id),
      getOrderItemSellerIdDirect(physical.order_item_id),
      physicalOrderRepository.findAllAdminIds(),
    ])

    const meta        = { order_id: physical.order_id, order_number: orderNumber }
    const buyerSeller = [buyerId, sellerId].filter((id): id is string => id !== null)

    await notify({ recipientIds: buyerSeller, type: 'order_update', event: 'shipment_updates', body: `Order ${orderNumber ?? physical.order_id} could not be delivered. Our team is looking into it.`, metadata: meta, orderId: physical.order_id })
    await notify({ recipientIds: adminIds,    type: 'order_update', body: `Order ${orderNumber ?? physical.order_id} has a delivery failure. Please review.`, metadata: meta, orderId: physical.order_id })

    return updated
  },

  // ── adminMarkDelayed ───────────────────────────────────────────────────────

  async adminMarkDelayed(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    notes:      string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, 'DELAYED_DELIVERY')

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  'DELAYED_DELIVERY',
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.notes,
      metadata:   {},
    })

    const orderNumber     = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const [buyerId, sellerId] = await Promise.all([
      getOrderBuyerIdDirect(physical.order_id),
      getOrderItemSellerIdDirect(physical.order_item_id),
    ])

    const recipientIds = [buyerId, sellerId].filter((id): id is string => id !== null)
    await notify({
      recipientIds,
      type:     'order_update',
      event:    'shipment_updates',
      body:     `Order ${orderNumber ?? physical.order_id} has experienced a delivery delay. ${input.notes}`,
      metadata: { order_id: physical.order_id, order_number: orderNumber },
      orderId:  physical.order_id,
    })

    return updated
  },

  // ── adminHandlePickupFailure ───────────────────────────────────────────────

  async adminHandlePickupFailure(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    reason:     'PICKUP_FAILED' | 'COURIER_REJECTED_PICKUP'
    notes:      string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, input.reason)

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  input.reason,
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.notes,
      metadata:   { failure_reason: input.reason },
    })

    return updated
  },

  // ── updateCourierInfo ──────────────────────────────────────────────────────

  async updateCourierInfo(input: {
    physicalId:              string
    actorId:                 string
    actorRole:               string
    courier_name?:           string
    courier_service_type?:   CourierServiceType
    tracking_id?:            string
    shipping_cost?:          number
    estimated_delivery_date?: string
    pickup_address?:         string
  }): Promise<OrderItemPhysical> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    if (physical.delivery_status === 'DELIVERED' || physical.delivery_status === 'CANCELLED') {
      throw new ValidationError('Cannot update courier info on a completed or cancelled item')
    }

    const patch: Parameters<typeof physicalOrderRepository.updateCourierInfo>[1] = {}
    if (input.courier_name           !== undefined) patch.courier_name            = input.courier_name
    if (input.courier_service_type   !== undefined) patch.courier_service_type    = input.courier_service_type
    if (input.tracking_id            !== undefined) patch.tracking_id             = input.tracking_id
    if (input.shipping_cost          !== undefined) patch.shipping_cost           = input.shipping_cost
    if (input.estimated_delivery_date !== undefined) patch.estimated_delivery_date = input.estimated_delivery_date
    if (input.pickup_address         !== undefined) patch.pickup_address          = input.pickup_address

    return physicalOrderRepository.updateCourierInfo(physical.id, patch)
  },

  // ── cancelItem ────────────────────────────────────────────────────────────

  async cancelItem(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    reason:     string
  }): Promise<OrderItemPhysical> {
    const lockKey = `order:cancel:lock:${input.physicalId}`
    const locked  = await acquireLock(lockKey, 10)
    if (!locked) throw new ConflictError('This order item is already being processed. Please try again.')

    try {
      const physical = await physicalOrderRepository.findById(input.physicalId)
      if (!physical) throw new NotFoundError('Physical order item')

      if (physical.delivery_status === 'CANCELLED') throw new ConflictError('This item has already been cancelled')
      if (physical.timeline_status === 'DELIVERED') throw new ForbiddenError('Cannot cancel a delivered order. Request a refund instead.')

      // An ARTIST account can also be the buyer of someone else's artwork, so
      // the cancelling party is resolved from the order itself rather than
      // from the account role alone.
      let actorRole: 'admin' | 'artist' | 'buyer' = 'admin'

      if (input.actorRole !== 'ADMIN') {
        assertRole(input.actorRole, ['USER', 'ARTIST'])

        if (!BUYER_ARTIST_CANCELLABLE_STATES.has(physical.timeline_status)) {
          throw new ForbiddenError('Cancellation is no longer possible at this stage. Contact support.')
        }

        const [orderBuyerId, itemSellerId] = await Promise.all([
          getOrderBuyerIdDirect(physical.order_id),
          getOrderItemSellerIdDirect(physical.order_item_id),
        ])

        if (orderBuyerId === input.actorId) {
          actorRole = 'buyer'
        } else if (input.actorRole === 'ARTIST' && itemSellerId === input.actorId) {
          actorRole = 'artist'
        } else {
          throw new ForbiddenError(
            input.actorRole === 'ARTIST'
              ? 'You are not the buyer or seller of this item'
              : 'You are not the buyer of this order',
          )
        }
      }

      const { physical: cancelled } = await physicalOrderRepository.transitionStatus({
        physicalId: physical.id,
        newStatus:  'ORDER_FAILED_TO_CONFIRM',
        isPending:  false,
        actorId:    input.actorId,
        actorRole,
        notes:      `Cancelled by ${actorRole}. Reason: ${input.reason}`,
        metadata:   { cancelled_by: actorRole, reason: input.reason },
      })

      await cancelConfirmationTimeout(physical.id)

      const orderNumber     = await physicalOrderRepository.getOrderNumber(physical.order_id)
      const [buyerId, sellerId] = await Promise.all([
        getOrderBuyerIdDirect(physical.order_id),
        getOrderItemSellerIdDirect(physical.order_item_id),
      ])

      if (sellerId) {
        await requestShipmentCancellation(physical.order_id, sellerId).catch((err: unknown) => {
          console.error('[cancelItem] Failed to queue shipment cancellation', err)
        })
      }

      const recipientIds = [buyerId, sellerId].filter((id): id is string => id !== null)
      await notify({
        recipientIds,
        type:     'order_update',
        event:    'order_canceled',
        body:     `Order ${orderNumber ?? physical.order_id} has been cancelled. ${input.reason}`,
        metadata: { order_id: physical.order_id, order_number: orderNumber, cancelled_by: actorRole },
        orderId:  physical.order_id,
      })

      return cancelled
    } finally {
      await releaseLock(lockKey)
    }
  },

  // ── artistRequestRefund ───────────────────────────────────────────────────

  async artistRequestRefund(input: {
    physicalId: string
    actorId:    string
    actorRole:  string
    reason:     string
  }): Promise<RefundRequest> {
    assertRole(input.actorRole, ['ARTIST'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    const sellerId = await getOrderItemSellerIdDirect(physical.order_item_id)
    if (sellerId !== input.actorId) throw new ForbiddenError('You are not the seller of this item')

    if (physical.refund_status !== 'NONE') {
      throw new ConflictError('A refund has already been initiated for this item')
    }

    const request = await physicalOrderRepository.createRefundRequest({
      order_item_physical_id: physical.id,
      order_id:               physical.order_id,
      requested_by:           input.actorId,
      reason:                 input.reason,
    })

    await physicalOrderRepository.updateRefundState(physical.id, {
      refund_status:       'PENDING',
      refund_initiated_at: new Date(),
    })

    const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const adminIds    = await physicalOrderRepository.findAllAdminIds()

    await notify({
      recipientIds: adminIds,
      type:         'order_update',
      body:         `Artist requested a refund for order ${orderNumber ?? physical.order_id}. Reason: ${input.reason}`,
      metadata:     { order_id: physical.order_id, order_number: orderNumber, request_id: request.id },
      orderId:      physical.order_id,
    })

    return request
  },

  // ── adminProcessRefund ─────────────────────────────────────────────────────
  // Admin approves or rejects. On approval: deducts 14% fee from item_cost,
  // writes DEBIT ledger entry for buyer, never refunds shipping.

  async adminProcessRefund(input: {
    requestId:    string
    actorId:      string
    actorRole:    string
    decision:     'APPROVED' | 'REJECTED'
    admin_notes?: string
    item_cost?:   number
    order_number?: string
  }): Promise<{ request: RefundRequest; physical: OrderItemPhysical }> {
    assertRole(input.actorRole, ['ADMIN'])

    const allPending = await physicalOrderRepository.findPendingRefundRequests()
    const request    = allPending.find(r => r.id === input.requestId)
    if (!request) throw new NotFoundError('Refund request')

    const physical = await physicalOrderRepository.findById(request.order_item_physical_id)
    if (!physical) throw new NotFoundError('Physical order item')

    const refundRequestPatch: { status: RefundRequest['status']; reviewed_by: string; admin_notes?: string } = {
      status: input.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED',
      reviewed_by: input.actorId,
    }
    if (input.admin_notes !== undefined) refundRequestPatch.admin_notes = input.admin_notes

    if (input.decision === 'REJECTED') {
      const updatedRequest = await physicalOrderRepository.updateRefundRequest(request.id, refundRequestPatch)
      await physicalOrderRepository.updateRefundState(physical.id, { refund_status: 'NONE' })

      const buyerId = await getOrderBuyerIdDirect(physical.order_id)
      if (buyerId) {
        await notify({
          recipientIds: [buyerId],
          type: 'order_update',
          body: `Your refund request for order ${input.order_number ?? physical.order_id} was declined.${input.admin_notes ? ` Note: ${input.admin_notes}` : ''}`,
          metadata: { order_id: physical.order_id },
          orderId: physical.order_id,
        })
      }

      return { request: updatedRequest, physical }
    }

    // APPROVED
    if (input.item_cost == null) {
      throw new ValidationError('item_cost is required when approving a refund')
    }

    const refundableAmt = input.item_cost - (input.item_cost * PLATFORM_SERVICE_FEE_RATE)

    const updatedRequest    = await physicalOrderRepository.updateRefundRequest(request.id, refundRequestPatch)
    let   updatedPhysical   = await physicalOrderRepository.updateRefundState(physical.id, {
      refund_status:       'PROCESSING',
      refund_amount:       refundableAmt,
      refund_initiated_at: new Date(),
    })

    try {
      const buyerId = await getOrderBuyerIdDirect(physical.order_id)
      if (!buyerId) throw new Error('Buyer not found for refund ledger entry')

      const currentBalance = await orderRepository.getWalletBalance(buyerId)
      await orderRepository.appendWalletLedgerEntry({
        user_id:        buyerId,
        transaction_id: null,
        order_id:       physical.order_id,
        order_item_id:  physical.order_item_id,
        type:           'CREDIT',
        category:       'REFUND',
        hold_status:    'AVAILABLE',
        amount:         refundableAmt,
        balance_after:  currentBalance + refundableAmt,
        description:    `Refund for order ${input.order_number ?? physical.order_id} (item cost minus ${(PLATFORM_SERVICE_FEE_RATE * 100).toFixed(0)}% platform fee; shipping non-refundable)`,
      })

      updatedPhysical = await physicalOrderRepository.updateRefundState(physical.id, {
        refund_status:       'COMPLETED',
        refund_completed_at: new Date(),
      })

      const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
      await notify({
        recipientIds: [buyerId],
        type:         'order_update',
        event:        'refund_issued',
        body:         `Your refund of ${refundableAmt.toFixed(2)} USDT for order ${orderNumber ?? physical.order_id} has been processed.`,
        metadata:     { order_id: physical.order_id, order_number: orderNumber, refund_amount: refundableAmt },
        orderId:      physical.order_id,
      })

      const orderNumber2 = await physicalOrderRepository.getOrderNumber(physical.order_id)
      physicalOrderService.generateInvoice({
        orderId:      physical.order_id,
        orderNumber:  orderNumber2 ?? physical.order_id,
        buyerId,
        sellerId:     request.requested_by,
        generatedBy:  input.actorId,
        trigger:      'refund_processed',
      }).catch(err => console.error('[physicalOrderService] refund invoice failed:', err))

    } catch (walletErr) {
      updatedPhysical = await physicalOrderRepository.updateRefundState(physical.id, {
        refund_status: 'FAILED',
        refund_notes:  `Ledger credit failed: ${(walletErr as Error).message}`,
      })

      const adminIds = await physicalOrderRepository.findAllAdminIds()
      await notify({
        recipientIds: adminIds,
        type:         'order_update',
        body:         `Refund for order ${physical.order_id} failed at ledger stage. Manual intervention required.`,
        metadata:     { order_id: physical.order_id, error: (walletErr as Error).message },
        orderId:      physical.order_id,
      })
    }

    return { request: updatedRequest, physical: updatedPhysical }
  },

  // ── addDeliveryProof ───────────────────────────────────────────────────────

  async addDeliveryProof(input: {
    physicalId:           string
    actorId:              string
    actorRole:            string
    cloudinary_public_id: string
    secure_url:           string
    mime_type:            string
    file_size_bytes:      number
  }): Promise<DeliveryProof> {
    assertRole(input.actorRole, ['ADMIN'])

    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    if (physical.timeline_status !== 'DELIVERED') {
      throw new ValidationError('Delivery proof can only be uploaded after the item is marked as delivered')
    }

    return physicalOrderRepository.addDeliveryProof({
      order_item_physical_id: physical.id,
      order_id:               physical.order_id,
      cloudinary_public_id:   input.cloudinary_public_id,
      secure_url:             input.secure_url,
      mime_type:              input.mime_type,
      file_size_bytes:        input.file_size_bytes,
      uploaded_by:            input.actorId,
      uploader_role:          'admin',
    })
  },

  // ── getOrderView ───────────────────────────────────────────────────────────

  async getOrderView(physicalId: string, requesterId: string, requesterRole: string): Promise<{
    physical:         OrderItemPhysical
    timeline:         OrderTimelineEvent[]
    delivery_proofs:  DeliveryProof[]
    invoice:          OrderInvoice | null
    receipt:          OrderReceipt | null
    refund_requests:  RefundRequest[]
    order_item:       OrderItem
    order_number:     string | null
    delivery_address: {
      full_name: string
      phone: string
      address_line_1: string
      address_line_2: string | null
      city: string
      state: string
      postal_code: string
      country_code: string
    } | null
    buyer:  { id: string; username: string; avatar_url: string | null } | null
    seller: { id: string; username: string; avatar_url: string | null } | null
    // true when no order_item_physical row exists yet (payment pending / failed / expired)
    // and the view was built from the order item instead.
    is_provisional:   boolean
  }> {
    const physical = await physicalOrderRepository.findById(physicalId)
    // A physical artwork is a physical order whatever its payment state: with no
    // physical row yet, `physicalId` is the order item id and a provisional view is returned.
    if (!physical) return this._getProvisionalView(physicalId, requesterId, requesterRole)

    const [buyerId, sellerId] = await Promise.all([
      getOrderBuyerIdDirect(physical.order_id),
      getOrderItemSellerIdDirect(physical.order_item_id),
    ])

    // An ARTIST account can be the seller of this item or, like any other
    // account, the buyer of it; a USER account can only ever be the buyer.
    if (requesterRole === 'USER' && buyerId !== requesterId) {
      throw new ForbiddenError('Access denied')
    }
    if (requesterRole === 'ARTIST' && buyerId !== requesterId && sellerId !== requesterId) {
      throw new ForbiddenError('Access denied')
    }

    const [timeline, delivery_proofs, invoice, receipt, refund_requests, delivery_address, order_item, order_number] = await Promise.all([
      physicalOrderRepository.getTimeline(physical.id),
      physicalOrderRepository.getDeliveryProofs(physical.id),
      physicalOrderRepository.getLatestInvoice(physical.order_id),
      physicalOrderRepository.getReceipt(physical.order_id),
      physicalOrderRepository.getRefundRequests(physical.order_id),
      physicalOrderRepository.getShippingAddress(physical.order_id),
      physicalOrderRepository.getOrderItem(physical.order_item_id),
      physicalOrderRepository.getOrderNumber(physical.order_id),
    ])

    if (!order_item) throw new NotFoundError('Order item')

    const [buyer, seller] = await Promise.all([
      buyerId  ? physicalOrderRepository.getUserProfile(buyerId)  : Promise.resolve(null),
      sellerId ? physicalOrderRepository.getUserProfile(sellerId) : Promise.resolve(null),
    ])

    return { physical, timeline, delivery_proofs, invoice, receipt, refund_requests, order_item, order_number, delivery_address, buyer, seller, is_provisional: false }
  },

  // ── _getProvisionalView ────────────────────────────────────────────────────
  // Detail view for a physical order item that has no order_item_physical row yet.
  // Same shape as getOrderView so the buyer gets the regular physical detail:
  // nothing has shipped, so tracking, timeline, proofs, invoice and receipt are empty.

  async _getProvisionalView(orderItemId: string, requesterId: string, requesterRole: string) {
    const found = await physicalOrderRepository.findUnfulfilledByOrderItemId(orderItemId)
    if (!found) throw new NotFoundError('Physical order item')
    const { entry, buyer_id } = found

    // Nothing has been fulfilled, so only the buyer (or an admin) may see it;
    // the artist is not shown an order that has not been paid.
    if (requesterRole !== 'ADMIN' && buyer_id !== requesterId) throw new ForbiddenError('Access denied')

    const physical: OrderItemPhysical = {
      id:                      entry.id,
      order_item_id:           entry.order_item_id,
      order_id:                entry.order_id,
      timeline_status:         entry.timeline_status,
      delivery_status:         entry.delivery_status,
      shipping_cost:           entry.shipping_cost,
      courier_name:            entry.courier_name,
      courier_service_type:    entry.courier_service_type,
      shipment_id:             entry.shipment_id,
      tracking_url:            entry.tracking_url,
      tracking_id:             entry.tracking_id,
      estimated_delivery_date: entry.estimated_delivery_date,
      pickup_address:          entry.pickup_address,
      refund_status:           entry.refund_status,
      refund_amount:           entry.refund_amount,
      refund_initiated_at:     entry.refund_initiated_at,
      refund_completed_at:     entry.refund_completed_at,
      refund_notes:            entry.refund_notes,
      confirmed_at:            entry.confirmed_at,
      picked_up_at:            entry.picked_up_at,
      in_transit_at:           entry.in_transit_at,
      delivered_at:            entry.delivered_at,
      created_at:              entry.created_at,
      updated_at:              entry.updated_at,
    }

    const sellerId = await getOrderItemSellerIdDirect(orderItemId)
    const [refund_requests, delivery_address, order_item, buyer, seller] = await Promise.all([
      physicalOrderRepository.getRefundRequests(physical.order_id),
      physicalOrderRepository.getShippingAddress(physical.order_id),
      physicalOrderRepository.getOrderItem(orderItemId),
      physicalOrderRepository.getUserProfile(buyer_id),
      sellerId ? physicalOrderRepository.getUserProfile(sellerId) : Promise.resolve(null),
    ])

    if (!order_item) throw new NotFoundError('Order item')

    return {
      physical,
      timeline:        [] as OrderTimelineEvent[],
      delivery_proofs: [] as DeliveryProof[],
      invoice:         null,
      receipt:         null,
      refund_requests,
      order_item,
      order_number:    entry.order_number,
      delivery_address,
      buyer,
      seller,
      is_provisional:  true,
    }
  },

  // ── List helpers ───────────────────────────────────────────────────────────
  // Named presets ("all" | "live" | "delivered" | ...) resolve to the
  // underlying delivery_status/timeline_status filters server-side so the
  // frontend tabs don't need to know the raw enum semantics.

  // My Orders must show every purchase, not only the ones with a physical row.
  // order_item_physical rows only appear after payment confirms (and never for
  // digital items), so unpaid / expired / digital order items are merged in
  // here as lightweight entries. When there is nothing to merge this is the
  // original DB-paginated query, unchanged.

  async listForBuyer(buyerId: string, view: BuyerOrderView, filters: PhysicalOrderFilters) {
    const resolved = this._resolveBuyerView(view, filters)

    // Timeline filters only apply to real physical rows.
    const physicalOnly = Boolean(resolved.timeline_status || resolved.timeline_status_in)
    const unfulfilled  = physicalOnly ? [] : await physicalOrderRepository.findBuyerItemsWithoutPhysicalRow(buyerId)

    const term     = resolved.search?.trim().toLowerCase()
    const fromTime = resolved.date_from ? new Date(resolved.date_from).getTime() : null
    const toTime   = resolved.date_to   ? new Date(resolved.date_to).getTime()   : null

    const extras = unfulfilled.filter(entry => {
      if (resolved.delivery_status && entry.delivery_status !== resolved.delivery_status) return false
      if (term) {
        const inTitle  = entry.order_item.artwork_title.toLowerCase().includes(term)
        const inNumber = (entry.order_number ?? '').toLowerCase().includes(term)
        if (!inTitle && !inNumber) return false
      }
      const created = entry.created_at.getTime()
      if (fromTime !== null && created < fromTime) return false
      if (toTime   !== null && created > toTime)   return false
      return true
    })

    if (!extras.length) return physicalOrderRepository.findByBuyerWithItems(buyerId, resolved)

    // Merge: load every matching physical row (a buyer's order history is small),
    // combine with the extras, sort, then paginate in memory.
    const merged: OrderItemPhysicalListEntry[] = [...extras]
    for (let p = 1; p <= 200; p++) {
      const res = await physicalOrderRepository.findByBuyerWithItems(buyerId, { ...resolved, page: p, limit: 50 })
      merged.push(...res.data)
      if (!res.has_next) break
    }

    const dir     = resolved.sort_order === 'asc' ? 1 : -1
    const valueOf = (e: OrderItemPhysicalListEntry) =>
      e.order_item.unit_price * e.order_item.quantity + (e.shipping_cost ?? 0)

    merged.sort((a, b) => {
      const byDate = (a.created_at.getTime() - b.created_at.getTime()) * dir
      if (resolved.sort_by !== 'value') return byDate
      return (valueOf(a) - valueOf(b)) * dir || b.created_at.getTime() - a.created_at.getTime()
    })

    const page        = Math.max(1, resolved.page ?? 1)
    const limit       = Math.min(50, Math.max(1, resolved.limit ?? 20))
    const total       = merged.length
    const total_pages = Math.ceil(total / limit)

    return {
      data:     merged.slice((page - 1) * limit, page * limit),
      total,
      page,
      limit,
      total_pages,
      has_next: page < total_pages,
      has_prev: page > 1,
    }
  },

  async listForArtist(sellerId: string, view: ArtistOrderView, filters: PhysicalOrderFilters) {
    const resolved = await this._resolveArtistView(view, filters)
    if (resolved.__empty) {
      return { data: [], total: 0, page: filters.page ?? 1, limit: filters.limit ?? 20, total_pages: 0, has_next: false, has_prev: false }
    }
    return physicalOrderRepository.findBySellerWithItems(sellerId, resolved.filters)
  },

  async adminList(filters: PhysicalOrderFilters) {
    return physicalOrderRepository.findAllAdminList(filters)
  },

  async adminListRefundRequests(): Promise<RefundRequest[]> {
    return physicalOrderRepository.findPendingRefundRequests()
  },

  // ── updateShippingAddress ──────────────────────────────────────────────────
  // Admin-only. Buyers cannot edit their own order; only the shipping/
  // delivery address is mutable, and only by an admin, since the address
  // snapshot otherwise stays immutable for invoice/receipt integrity.

  async updateShippingAddress(input: {
    orderId:   string
    actorId:   string
    actorRole: string
    address: {
      full_name:       string
      phone:           string
      address_line_1:  string
      address_line_2?: string | null
      city:            string
      state:           string
      postal_code:     string
      country_code:    string
    }
  }) {
    assertRole(input.actorRole, ['ADMIN'])

    const updated = await orderRepository.updateShippingAddress(input.orderId, {
      full_name:      input.address.full_name,
      phone:          input.address.phone,
      address_line_1: input.address.address_line_1,
      address_line_2: input.address.address_line_2 ?? null,
      city:           input.address.city,
      state:          input.address.state,
      postal_code:    input.address.postal_code,
      country_code:   input.address.country_code,
    })

    if (!updated) throw new NotFoundError('Order')

    const orderNumber = await physicalOrderRepository.getOrderNumber(input.orderId)
    const buyerId      = updated.buyer_id

    await notify({
      recipientIds: [buyerId],
      type:         'order_update',
      body:         `The delivery address for order ${orderNumber ?? input.orderId} was updated by our team.`,
      metadata:     { order_id: input.orderId, order_number: orderNumber },
      orderId:      input.orderId,
    })

    return updated
  },

  // ── generateInvoice ────────────────────────────────────────────────────────

  async generateInvoice(input: {
    orderId:     string
    orderNumber: string
    buyerId:     string
    sellerId:    string
    generatedBy: string
    trigger:     OrderInvoice['trigger']
  }): Promise<OrderInvoice | null> {
    try {
      const [buyer, seller, physicals] = await Promise.all([
        physicalOrderRepository.getUserProfile(input.buyerId),
        physicalOrderRepository.getUserProfile(input.sellerId),
        physicalOrderRepository.findByOrderId(input.orderId),
      ])

      if (!buyer || !seller || !physicals.length) return null

      const items = physicals.map(p => ({
        title:         `Physical artwork item`,
        unit_price:    0,
        shipping_cost: p.shipping_cost ?? 0,
        courier_name:  p.courier_name,
        service_type:  p.courier_service_type as string | null,
      }))

      const totalRefund  = physicals.reduce((sum, p) => sum + (p.refund_amount ?? 0), 0)
      const refundStatus = physicals[0]?.refund_status ?? 'NONE'

      return invoiceService.generate({
        order_id:      input.orderId,
        order_number:  input.orderNumber,
        purchase_date: new Date(),
        buyer:         { id: buyer.id, username: buyer.username },
        seller:        { id: seller.id, username: seller.username },
        items,
        currency:      'USDT',
        refund_amount: totalRefund > 0 ? totalRefund : null,
        refund_status: refundStatus,
        generated_by:  input.generatedBy,
        trigger:       input.trigger,
      })
    } catch (err) {
      console.error('[physicalOrderService] generateInvoice error:', err)
      return null
    }
  },

  // ── generateReceipt ────────────────────────────────────────────────────────
  // One per order — proof of payment, distinct from the itemized invoice.
  // Pulls amount/method/reference from the confirmed transaction.

  async generateReceipt(input: {
    orderId:     string
    orderNumber: string
    buyerId:     string
    generatedBy: string
  }): Promise<OrderReceipt | null> {
    try {
      const [buyer, transaction] = await Promise.all([
        physicalOrderRepository.getUserProfile(input.buyerId),
        orderRepository.findTransactionByOrder(input.orderId),
      ])

      if (!buyer || !transaction) return null

      return receiptService.generate({
        order_id:              input.orderId,
        order_number:          input.orderNumber,
        payment_date:          transaction.confirmed_at ?? transaction.created_at,
        buyer:                 { id: buyer.id, username: buyer.username },
        amount_paid:           transaction.amount,
        currency:              transaction.currency,
        payment_method:        transaction.network,
        transaction_reference: transaction.tx_hash,
        generated_by:          input.generatedBy,
      })
    } catch (err) {
      console.error('[physicalOrderService] generateReceipt error:', err)
      return null
    }
  },

  // ── notifyAutoCancel ───────────────────────────────────────────────────────

  async notifyAutoCancel(physicalId: string, orderId: string): Promise<void> {
    const physical = await physicalOrderRepository.findById(physicalId).catch(() => null)
    if (!physical) return

    const orderNumber     = await physicalOrderRepository.getOrderNumber(orderId)
    const [buyerId, sellerId, adminIds] = await Promise.all([
      getOrderBuyerIdDirect(orderId),
      getOrderItemSellerIdDirect(physical.order_item_id),
      physicalOrderRepository.findAllAdminIds(),
    ])

    if (sellerId) {
      await requestShipmentCancellation(orderId, sellerId).catch((err: unknown) => {
        console.error('[notifyAutoCancel] Failed to queue shipment cancellation', err)
      })
    }

    const meta        = { order_id: orderId, order_number: orderNumber, auto_cancelled: true }
    const buyerSeller = [buyerId, sellerId].filter((id): id is string => id !== null)

    await Promise.all([
      notify({
        recipientIds: buyerSeller,
        type:         'order_update',
        body:         `Order ${orderNumber ?? orderId} was automatically cancelled — artist did not confirm within 14 days.`,
        metadata:     meta,
        orderId,
      }),
      notify({
        recipientIds: adminIds,
        type:         'order_update',
        body:         `Order ${orderNumber ?? orderId} was auto-cancelled after 14-day confirmation timeout.`,
        metadata:     meta,
        orderId,
      }),
    ])
  },

  // ── Private: simple admin transition ──────────────────────────────────────

  // ── systemAdvanceTo ────────────────────────────────────────────────────────
  // Applies a carrier-reported milestone. Walks every intermediate pending and
  // active state in order, so the timeline reads the same as when an admin
  // advances it by hand, and does nothing when the item is already at or past
  // the reported state (late or duplicated carrier events).

  async systemAdvanceTo(input: {
    physicalId: string
    target:     CarrierTarget
    notes:      string
    metadata?:  Record<string, unknown>
  }): Promise<{ applied: TimelineStatus[] }> {
    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    const steps = stepsTo(physical.timeline_status, input.target)
    if (steps === null) {
      throw new ValidationError(`Cannot move from ${physical.timeline_status} to ${input.target}`)
    }
    if (steps.length === 0) return { applied: [] }

    let current = physical.timeline_status
    for (const [index, step] of steps.entries()) {
      assertValidTransition(current, step)
      await physicalOrderRepository.transitionStatus({
        physicalId: physical.id,
        newStatus:  step,
        isPending:  isPendingStatus(step),
        actorId:    null,
        actorRole:  'system',
        notes:      index === steps.length - 1 ? input.notes : 'Carrier update',
        metadata:   { source: 'terminal', ...(input.metadata ?? {}) },
      })
      current = step
    }

    await this._announceCarrierProgress(physical, input.target, input.notes).catch((err: unknown) => {
      console.error('[systemAdvanceTo] Failed to announce carrier progress', err)
    })

    return { applied: steps }
  },

  async _announceCarrierProgress(
    physical: OrderItemPhysical,
    target:   CarrierTarget,
    notes:    string,
  ): Promise<void> {
    const orderNumber = await physicalOrderRepository.getOrderNumber(physical.order_id)
    const reference   = orderNumber ?? physical.order_id
    const [buyerId, sellerId] = await Promise.all([
      getOrderBuyerIdDirect(physical.order_id),
      getOrderItemSellerIdDirect(physical.order_item_id),
    ])
    const meta        = { order_id: physical.order_id, order_number: orderNumber }
    const buyerSeller = [buyerId, sellerId].filter((id): id is string => id !== null)
    const buyerOnly   = buyerId ? [buyerId] : []

    switch (target) {
      case 'IN_TRANSIT_ACTIVE':
        await notify({ recipientIds: buyerOnly, type: 'order_update', event: 'shipment_updates', body: `Order ${reference} is on its way.${physical.tracking_id ? ` Tracking: ${physical.tracking_id}` : ''}`, metadata: meta, orderId: physical.order_id })
        return
      case 'OUT_FOR_DELIVERY_ACTIVE':
        await notify({ recipientIds: buyerOnly, type: 'order_update', event: 'shipment_updates', body: `Order ${reference} is out for delivery.`, metadata: meta, orderId: physical.order_id })
        return
      case 'DELAYED_DELIVERY':
        await notify({ recipientIds: buyerSeller, type: 'order_update', event: 'shipment_updates', body: `Order ${reference} has experienced a delivery delay. ${notes}`, metadata: meta, orderId: physical.order_id })
        return
      case 'DELIVERED':
        try {
          await orderRepository.transitionDeliveryHold(physical.order_item_id, config.wallet.holdPeriodDays)
        } catch (err) {
          console.error('[physicalOrderService] transitionDeliveryHold failed:', err)
        }
        await notify({ recipientIds: buyerSeller, type: 'order_update', event: 'order_delivered', body: `Order ${reference} has been delivered successfully.`, metadata: meta, orderId: physical.order_id })
        return
      case 'DELIVERY_FAILED': {
        const adminIds = await physicalOrderRepository.findAllAdminIds()
        await notify({ recipientIds: buyerSeller, type: 'order_update', event: 'shipment_updates', body: `Order ${reference} could not be delivered. Our team is looking into it.`, metadata: meta, orderId: physical.order_id })
        await notify({ recipientIds: adminIds, type: 'order_update', body: `Order ${reference} has a delivery failure. Please review.`, metadata: meta, orderId: physical.order_id })
        return
      }
      case 'PICKUP_FAILED': {
        const adminIds = await physicalOrderRepository.findAllAdminIds()
        await notify({ recipientIds: [...adminIds, ...(sellerId ? [sellerId] : [])], type: 'order_update', event: 'shipment_updates', body: `The pickup for order ${reference} did not go ahead. ${notes}`, metadata: meta, orderId: physical.order_id })
        return
      }
    }
  },

  async _adminSimpleTransition(input: {
    physicalId:  string
    actorId:     string
    newStatus:   TimelineStatus
    eventNotes:  string
    metadata?:   Record<string, unknown>
  }): Promise<OrderItemPhysical> {
    const physical = await physicalOrderRepository.findById(input.physicalId)
    if (!physical) throw new NotFoundError('Physical order item')

    assertValidTransition(physical.timeline_status, input.newStatus)

    const { physical: updated } = await physicalOrderRepository.transitionStatus({
      physicalId: physical.id,
      newStatus:  input.newStatus,
      isPending:  false,
      actorId:    input.actorId,
      actorRole:  'admin',
      notes:      input.eventNotes,
      metadata:   input.metadata ?? {},
    })

    return updated
  },

  // ── Private: named buyer view resolver ─────────────────────────────────────
  // "all" passes through; "live"/"delivered"/"cancelled" map to delivery_status
  // since that's the buyer-facing grouping already decoupled from the granular
  // timeline_status.

  _resolveBuyerView(view: BuyerOrderView, filters: PhysicalOrderFilters): PhysicalOrderFilters {
    if (view === 'all') return filters
    const delivery_status =
      view === 'live'      ? 'LIVE' as const :
      view === 'delivered' ? 'DELIVERED' as const :
      'CANCELLED' as const
    return { ...filters, delivery_status }
  },

  // ── Private: named artist view resolver ─────────────────────────────────────
  // "pending" has no single delivery_status/timeline_status equivalent — it
  // spans several pre-confirmation TimelineStatus values — so it cannot be
  // expressed as a single filter field. We resolve it by pre-fetching the
  // matching order_item_physical IDs and intersecting client-side via a
  // dedicated repository call would be wasteful; instead "pending" disables
  // the timeline_status filter the caller may have set and informs the
  // repository layer via an internal flag. Since PhysicalOrderFilters can
  // only carry a single timeline_status, "pending" is handled by issuing one
  // repository call per matching status and merging results in-memory,
  // capped to the requested page size after a combined sort.

  async _resolveArtistView(
    view: ArtistOrderView,
    filters: PhysicalOrderFilters,
  ): Promise<{ filters: PhysicalOrderFilters; __empty?: true }> {
    if (view === 'all')       return { filters }
    if (view === 'live')      return { filters: { ...filters, delivery_status: 'LIVE' } }
    if (view === 'completed') return { filters: { ...filters, delivery_status: 'DELIVERED' } }
    if (view === 'cancelled') return { filters: { ...filters, delivery_status: 'CANCELLED' } }

    // view === 'pending' — spans multiple TimelineStatus values
    // (ORDER_RECEIVED / _ACTIVE / AWAITING_CONFIRMATION / _ACTIVE).
    // If the caller also passed a single timeline_status that isn't one of
    // the pending statuses, the intersection is empty.
    if (filters.timeline_status && !ARTIST_PENDING_STATUSES.includes(filters.timeline_status)) {
      return { filters, __empty: true }
    }
    return {
      filters: {
        ...filters,
        delivery_status: 'LIVE',
        timeline_status: undefined,
        timeline_status_in: filters.timeline_status
          ? [filters.timeline_status]
          : ARTIST_PENDING_STATUSES,
      },
    }
  },
}