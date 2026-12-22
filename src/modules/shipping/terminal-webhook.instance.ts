import { config } from '@/config'
import { physicalOrderRepository } from '@/modules/order/repositories/physical-order.repository'
import { physicalOrderService } from '@/modules/order/services/physical-order.service'
import { RedisKeys, RedisTTL, redisDel, redisSetNx } from '@/modules/redis/redis.client'
import { enqueueTerminalWebhook } from './jobs/terminal-webhook.job'
import { orderShipmentRepository } from './repositories/order-shipment.repository'
import { shipmentAdjustmentRepository } from './repositories/shipment-adjustment.repository'
import { terminalWebhookEventRepository } from './repositories/terminal-webhook-event.repository'
import { orderReturnRepository } from './repositories/order-return.repository'
import { returnService } from './return.instance'
import { alertAdmins } from './shipping.notifications'
import { createTerminalWebhookService } from './services/terminal-webhook.service'

export const terminalWebhookService = createTerminalWebhookService({
  secret: config.terminal.apiKey,
  events: terminalWebhookEventRepository,
  enqueue: enqueueTerminalWebhook,
  shipments: orderShipmentRepository,
  advance: (input) => physicalOrderService.systemAdvanceTo(input),
  syncTracking: async (physicalIds, tracking) => {
    await Promise.all(
      physicalIds.map((physicalId) =>
        physicalOrderRepository.updateCourierInfo(physicalId, {
          tracking_id: tracking.trackingNumber,
          tracking_url: tracking.trackingUrl,
        }),
      ),
    )
  },
  adjustments: shipmentAdjustmentRepository,
  returns: {
    findByTerminalShipmentId: (ref) => orderReturnRepository.findByTerminalShipmentId(ref),
    handle: (record, plan, payload) => returnService.handleCarrierPlan(record, plan, payload),
  },
  alertAdmins: (shipment, body, metadata) => alertAdmins(shipment.orderId, shipment.id, body, metadata ?? {}),
  lockShipment: async (ref) => {
    const key = RedisKeys.terminalWebhookLock(ref)
    const acquired = await redisSetNx(key, '1', RedisTTL.terminalWebhookLock)
    return acquired ? () => redisDel(key) : null
  },
})
