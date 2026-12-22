import { createQueue } from '@/modules/queue/queue.factory'

export const TERMINAL_WEBHOOK_MAX_ATTEMPTS = 6

export const terminalWebhookQueue = createQueue<{ eventId: string }>('artsony:shipping:webhooks', {
  defaultJobOptions: {
    attempts: TERMINAL_WEBHOOK_MAX_ATTEMPTS,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: true,
    removeOnFail: false,
  },
})

export async function enqueueTerminalWebhook(eventId: string): Promise<void> {
  const jobId = `tw:${eventId}`
  const existing = await terminalWebhookQueue.getJob(jobId)
  if (existing) {
    const state = await existing.getState()
    if (state === 'completed' || state === 'failed') await existing.remove()
    else return
  }
  await terminalWebhookQueue.add({ eventId }, { jobId })
}
