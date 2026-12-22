import { createQueue } from '@/modules/queue/queue.factory'

export const RETURN_BOOKING_MAX_ATTEMPTS = 4

export const returnBookingQueue = createQueue<{ returnId: string }>('artsony:shipping:return-booking', {
  defaultJobOptions: {
    attempts: RETURN_BOOKING_MAX_ATTEMPTS,
    backoff: { type: 'exponential', delay: 60_000 },
    removeOnComplete: true,
    removeOnFail: false,
  },
})

export async function enqueueReturnBooking(returnId: string): Promise<void> {
  const jobId = `return-book:${returnId}`
  const existing = await returnBookingQueue.getJob(jobId)
  if (existing) {
    const state = await existing.getState()
    if (state === 'completed' || state === 'failed') await existing.remove()
    else return
  }
  await returnBookingQueue.add({ returnId }, { jobId })
}
