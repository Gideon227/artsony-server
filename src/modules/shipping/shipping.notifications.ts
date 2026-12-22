import { notificationService } from '@/modules/messaging/services/notification.service'
import { physicalOrderRepository } from '@/modules/order/repositories/physical-order.repository'

export async function sendShippingNotifications(
  recipientIds: string[],
  event: 'order_activated' | 'shipment_updates',
  body: string,
  orderId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  if (recipientIds.length === 0) return
  await Promise.all(
    recipientIds.map((recipientId) =>
      notificationService.create({
        recipientId,
        actorId: null,
        type: 'order_update' as never,
        event,
        entityId: orderId,
        entityType: 'order',
        data: { body, ...metadata },
      }),
    ),
  )
}

export async function alertAdminsGeneral(body: string, metadata: Record<string, unknown>) {
  const adminIds = await physicalOrderRepository.findAllAdminIds()
  await Promise.all(
    adminIds.map((recipientId) =>
      notificationService.create({
        recipientId,
        actorId: null,
        type: 'order_update' as never,
        event: 'shipment_updates',
        entityId: null,
        entityType: null,
        data: { body: body.slice(0, 300), ...metadata },
      }),
    ),
  )
}

export async function alertAdmins(orderId: string, shipmentId: string, body: string, metadata: Record<string, unknown>) {
  const adminIds = await physicalOrderRepository.findAllAdminIds()
  await sendShippingNotifications(adminIds, 'shipment_updates', body.slice(0, 300), orderId, {
    order_id: orderId,
    shipment_id: shipmentId,
    ...metadata,
  })
}
