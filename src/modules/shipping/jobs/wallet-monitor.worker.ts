import { createQueue } from '@/modules/queue/queue.factory'
import { walletMonitorService } from '../shipping-admin.instance'

const CHECK_EVERY_MS = 15 * 60 * 1000

const walletMonitorQueue = createQueue<Record<string, never>>('artsony:shipping:wallet-monitor', {
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true, attempts: 1 },
})

walletMonitorQueue.process(async () => {
  await walletMonitorService.run()
})

void walletMonitorQueue
  .add({}, { repeat: { every: CHECK_EVERY_MS }, jobId: 'terminal-wallet-monitor' })
  .catch((err: unknown) => console.error('[walletMonitor] Failed to schedule', err))
