import { createQueue } from '@/modules/queue/queue.factory'

export const SHIPMENT_CANCEL_MAX_ATTEMPTS = 6

export const shipmentCancelQueue = createQueue<{ orderId: string; sellerId: string }>('artsony:shipping:cancel', {
  defaultJobOptions: {
    attempts: SHIPMENT_CANCEL_MAX_ATTEMPTS,
    backoff: { type: 'exponential', delay: 30_000 },
    removeOnComplete: true,
    removeOnFail: false,
  },
})

export async function requestShipmentCancellation(orderId: string, sellerId: string): Promise<void> {
  const jobId = `ship-cancel:${orderId}:${sellerId}`
  const existing = await shipmentCancelQueue.getJob(jobId)
  if (existing) {
    const state = await existing.getState()
    if (state === 'completed' || state === 'failed') await existing.remove()
    else return
  }
  await shipmentCancelQueue.add({ orderId, sellerId }, { jobId })
}
