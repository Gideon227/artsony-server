import { returnBookingService } from '../return.instance'
import { RETURN_BOOKING_MAX_ATTEMPTS, returnBookingQueue } from './return-booking.job'

returnBookingQueue.process(async (job) => {
  const outcome = await returnBookingService.book(job.data.returnId)
  if (outcome.status === 'RETRY') throw new Error(outcome.message)
})

returnBookingQueue.on('failed', (job, error) => {
  if (job.attemptsMade >= (job.opts.attempts ?? RETURN_BOOKING_MAX_ATTEMPTS)) {
    void returnBookingService.giveUp(job.data.returnId, error.message).catch((err: unknown) => {
      console.error('[returnBooking] Failed to record exhausted retries', err)
    })
  }
})
