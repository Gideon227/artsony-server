import { createQueue } from '@/modules/queue/queue.factory'
import { orderShipmentRepository } from '../repositories/order-shipment.repository'
import { shipmentBookingService } from '../shipment-booking.instance'

const MAX_ATTEMPTS = 4
const BACKOFF_MS = 60_000

export const shipmentBookingQueue = createQueue<{ shipmentId: string }>('artsony:shipping:booking', {
  defaultJobOptions: {
    attempts: MAX_ATTEMPTS,
    backoff: { type: 'exponential', delay: BACKOFF_MS },
    removeOnComplete: true,
    removeOnFail: false,
  },
})

export async function enqueueShipmentBooking(shipmentId: string): Promise<void> {
  const jobId = `ship-book:${shipmentId}`
  const existing = await shipmentBookingQueue.getJob(jobId)
  if (existing) {
    const state = await existing.getState()
    if (state === 'completed' || state === 'failed') await existing.remove()
    else return
  }
  await shipmentBookingQueue.add({ shipmentId }, { jobId })
}

export async function requestShipmentBooking(orderId: string, sellerId: string): Promise<'QUEUED' | 'LEGACY'> {
  const shipment = await orderShipmentRepository.findByOrderAndSeller(orderId, sellerId)
  if (!shipment) return 'LEGACY'
  await enqueueShipmentBooking(shipment.id)
  return 'QUEUED'
}

shipmentBookingQueue.process(async (job) => {
  const outcome = await shipmentBookingService.book(job.data.shipmentId)
  if (outcome.status === 'RETRY') throw new Error(outcome.message)
})

shipmentBookingQueue.on('failed', (job, error) => {
  if (job.attemptsMade >= (job.opts.attempts ?? MAX_ATTEMPTS)) {
    void shipmentBookingService.giveUp(job.data.shipmentId, error.message).catch((err: unknown) => {
      console.error('[shipmentBooking] Failed to record exhausted retries', err)
    })
  }
})
