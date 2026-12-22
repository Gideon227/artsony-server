import type { ShippingTier } from '../shipping.constants'

export interface TierCandidate {
  amount: number
  etaMinutes: number
}

export type TierSelection<T extends TierCandidate> = Partial<Record<ShippingTier, T>>

const byPriceThenSpeed = <T extends TierCandidate>(a: T, b: T) =>
  a.amount - b.amount || a.etaMinutes - b.etaMinutes

const bySpeedThenPrice = <T extends TierCandidate>(a: T, b: T) =>
  a.etaMinutes - b.etaMinutes || a.amount - b.amount

export function selectTiers<T extends TierCandidate>(candidates: readonly T[]): TierSelection<T> {
  if (candidates.length === 0) return {}

  const standard = [...candidates].sort(byPriceThenSpeed)[0] as T
  const priority = [...candidates].sort(bySpeedThenPrice)[0] as T

  const selection: TierSelection<T> = { STANDARD: standard }
  if (priority !== standard && priority.etaMinutes < standard.etaMinutes) {
    selection.PRIORITY = priority
  }

  const upper = selection.PRIORITY?.etaMinutes ?? 0
  const express = candidates
    .filter(
      (candidate) =>
        candidate !== standard &&
        candidate !== selection.PRIORITY &&
        candidate.etaMinutes < standard.etaMinutes &&
        candidate.etaMinutes > upper,
    )
    .sort(byPriceThenSpeed)[0]

  if (express) selection.EXPRESS = express
  return selection
}
