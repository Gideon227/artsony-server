import type { TerminalWallet } from '../clients/terminal.client'
import type { ShipmentRecord } from '../repositories/order-shipment.repository'

export interface WalletMonitorDeps {
  terminal: { getWalletBalance(): Promise<TerminalWallet> }
  cache: {
    get<T>(key: string): Promise<T | null>
    set<T>(key: string, value: T, ttlSeconds: number): Promise<void>
  }
  keys: { alert: string; lastBalance: string }
  ttl: { alert: number; lastBalance: number }
  lowBalanceThreshold: number
  awaitingFunding(limit: number): Promise<ShipmentRecord[]>
  requeue(shipmentId: string): Promise<void>
  alertAdmins(body: string, metadata: Record<string, unknown>): Promise<void>
}

export type WalletMonitorResult =
  | { status: 'UNAVAILABLE' }
  | { status: 'OK'; balance: number; currency: string; lowBalanceAlerted: boolean; requeued: number }

const REQUEUE_LIMIT = 20

export function createWalletMonitorService(deps: WalletMonitorDeps) {
  return {
    async run(): Promise<WalletMonitorResult> {
      let wallet: TerminalWallet
      try {
        wallet = await deps.terminal.getWalletBalance()
      } catch {
        return { status: 'UNAVAILABLE' }
      }

      const previous = await deps.cache.get<number>(deps.keys.lastBalance)
      await deps.cache.set(deps.keys.lastBalance, wallet.amount, deps.ttl.lastBalance)

      let lowBalanceAlerted = false
      if (deps.lowBalanceThreshold > 0 && wallet.amount < deps.lowBalanceThreshold) {
        const alreadyAlerted = await deps.cache.get<boolean>(deps.keys.alert)
        if (!alreadyAlerted) {
          await deps.cache.set(deps.keys.alert, true, deps.ttl.alert)
          await deps.alertAdmins(
            `The Terminal wallet is low: ${wallet.amount} ${wallet.currency} (alert threshold ${deps.lowBalanceThreshold}). Shipments cannot be booked once it runs out.`,
            { balance: wallet.amount, currency: wallet.currency },
          )
          lowBalanceAlerted = true
        }
      }

      let requeued = 0
      if (previous !== null && wallet.amount > previous) {
        const waiting = await deps.awaitingFunding(REQUEUE_LIMIT)
        for (const shipment of waiting) {
          await deps.requeue(shipment.id)
          requeued++
        }
      }

      return { status: 'OK', balance: wallet.amount, currency: wallet.currency, lowBalanceAlerted, requeued }
    },
  }
}
