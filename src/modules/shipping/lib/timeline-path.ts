import type { TimelineStatus } from '@/common/types/commerce.types'

const FORWARD: readonly TimelineStatus[] = [
  'AWAITING_PICKUP_ACTIVE',
  'PICKED_UP',
  'PICKED_UP_ACTIVE',
  'IN_TRANSIT',
  'IN_TRANSIT_ACTIVE',
  'OUT_FOR_DELIVERY',
  'OUT_FOR_DELIVERY_ACTIVE',
  'DELIVERED',
]

const PENDING_STATES: ReadonlySet<TimelineStatus> = new Set([
  'AWAITING_PICKUP',
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
])

const DIRECT_FAILURE_SOURCES: ReadonlySet<TimelineStatus> = new Set([
  'IN_TRANSIT_ACTIVE',
  'DELAYED_DELIVERY',
  'OUT_FOR_DELIVERY_ACTIVE',
])

export type CarrierTarget =
  | 'IN_TRANSIT_ACTIVE'
  | 'OUT_FOR_DELIVERY_ACTIVE'
  | 'DELIVERED'
  | 'DELAYED_DELIVERY'
  | 'DELIVERY_FAILED'
  | 'PICKUP_FAILED'

export function isPendingStatus(status: TimelineStatus): boolean {
  return PENDING_STATES.has(status)
}

function forwardIndex(status: TimelineStatus): number {
  if (status === 'DELAYED_DELIVERY') return FORWARD.indexOf('IN_TRANSIT_ACTIVE')
  return FORWARD.indexOf(status)
}

function forwardSteps(current: TimelineStatus, target: TimelineStatus): TimelineStatus[] | null {
  const from = current === 'AWAITING_PICKUP' ? -1 : forwardIndex(current)
  if (current !== 'AWAITING_PICKUP' && from === -1) return null

  const to = FORWARD.indexOf(target)
  if (to <= from) return []
  return FORWARD.slice(from + 1, to + 1)
}

/**
 * The ordered statuses an item must pass through to reach what the carrier
 * reported, or null when the item cannot get there from where it is. An empty
 * list means the item is already at or beyond the reported state, which is how
 * late and duplicated carrier events are absorbed.
 */
export function stepsTo(current: TimelineStatus, target: CarrierTarget): TimelineStatus[] | null {
  if (current === 'DELIVERED' || current === 'DELIVERY_FAILED') return []

  if (target === 'PICKUP_FAILED') {
    return current === 'AWAITING_PICKUP' || current === 'AWAITING_PICKUP_ACTIVE' ? ['PICKUP_FAILED'] : []
  }

  if (target === 'DELAYED_DELIVERY') {
    if (current === 'DELAYED_DELIVERY' || forwardIndex(current) >= FORWARD.indexOf('OUT_FOR_DELIVERY')) return []
    const toTransit = forwardSteps(current, 'IN_TRANSIT_ACTIVE')
    return toTransit ? [...toTransit, 'DELAYED_DELIVERY'] : null
  }

  if (target === 'DELIVERY_FAILED') {
    if (DIRECT_FAILURE_SOURCES.has(current)) return ['DELIVERY_FAILED']
    if (current === 'OUT_FOR_DELIVERY') return ['OUT_FOR_DELIVERY_ACTIVE', 'DELIVERY_FAILED']
    const toTransit = forwardSteps(current, 'IN_TRANSIT_ACTIVE')
    return toTransit ? [...toTransit, 'DELIVERY_FAILED'] : null
  }

  return forwardSteps(current, target)
}
