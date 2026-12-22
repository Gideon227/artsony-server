import { shipmentCancellationService } from '../shipment-cancellation.instance'
import { SHIPMENT_CANCEL_MAX_ATTEMPTS, shipmentCancelQueue } from './shipment-cancel.job'

shipmentCancelQueue.process(async (job) => {
  const outcome = await shipmentCancellationService.cancelIfEmpty(job.data.orderId, job.data.sellerId)
  if (outcome.status === 'RETRY') throw new Error(outcome.message)
})

shipmentCancelQueue.on('failed', (job, error) => {
  if (job.attemptsMade >= (job.opts.attempts ?? SHIPMENT_CANCEL_MAX_ATTEMPTS)) {
    console.error(`[shipmentCancel] Order ${job.data.orderId} / seller ${job.data.sellerId} failed permanently: ${error.message}`)
  }
})
