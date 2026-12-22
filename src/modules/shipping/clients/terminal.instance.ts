import { config } from '@/config'
import { createTerminalClient, type TerminalClient } from './terminal.client'

let instance: TerminalClient | null = null

export function getTerminalClient(): TerminalClient {
  instance ??= createTerminalClient(config.terminal)
  return instance
}
