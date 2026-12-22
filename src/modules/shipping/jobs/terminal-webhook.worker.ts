import { terminalWebhookService } from '../terminal-webhook.instance'
import { TERMINAL_WEBHOOK_MAX_ATTEMPTS, terminalWebhookQueue } from './terminal-webhook.job'

const CONCURRENCY = 5

terminalWebhookQueue.process(CONCURRENCY, async (job) => {
  await terminalWebhookService.process(job.data.eventId, job.attemptsMade + 1)
})

terminalWebhookQueue.on('failed', (job, error) => {
  if (job.attemptsMade >= (job.opts.attempts ?? TERMINAL_WEBHOOK_MAX_ATTEMPTS)) {
    console.error(`[terminalWebhook] Event ${job.data.eventId} failed permanently: ${error.message}`)
  }
})
