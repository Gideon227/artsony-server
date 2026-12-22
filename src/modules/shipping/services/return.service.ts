import { AppError, ForbiddenError, NotFoundError, ValidationError } from '@/common/errors'
import {
  computeReturnSettlement,
  isWithinReturnWindow,
  RETURN_REASON_CODES,
  returnWindowEndsAt,
  type ReturnReasonCode,
} from '../lib/return-policy'
import type { ShipmentPlan } from '../lib/webhook-events'
import type { ReturnPatch, ReturnRecord, ReturnStatus } from '../repositories/order-return.repository'

export interface ReturnableItem {
  physicalId: string
  orderItemId: string
  orderId: string
  buyerId: string
  sellerId: string
  timelineStatus: string
  deliveredAt: Date | null
  refundStatus: string
  lineTotal: number
}

export interface ReturnDeps {
  returns: {
    create(input: {
      orderItemPhysicalId: string
      orderItemId: string
      orderId: string
      buyerId: string
      sellerId: string
      reasonCode: ReturnReasonCode
      reasonText: string
      deliveredAt: Date
    }): Promise<{ created: ReturnRecord | null }>
    findById(id: string): Promise<ReturnRecord | undefined>
    findActiveForItem(physicalId: string): Promise<ReturnRecord | undefined>
    transition(id: string, from: readonly ReturnStatus[], patch: ReturnPatch & { status: ReturnStatus }): Promise<boolean>
    update(id: string, patch: ReturnPatch): Promise<void>
    claimRefund(id: string, amounts: { buyerRefund: number; sellerReversal: number }): Promise<boolean>
    releaseRefund(id: string): Promise<void>
  }
  loadItem(physicalId: string): Promise<ReturnableItem | undefined>
  enqueueBooking(returnId: string): Promise<void>
  wallet: {
    balanceOf(userId: string): Promise<number>
    credit(input: { userId: string; orderId: string; orderItemId: string; amount: number; balanceAfter: number; description: string }): Promise<void>
    debit(input: { userId: string; orderId: string; orderItemId: string; amount: number; balanceAfter: number; description: string }): Promise<void>
  }
  markItemRefunded(physicalId: string, amount: number): Promise<void>
  notify(recipientIds: string[], orderId: string, body: string, metadata?: Record<string, unknown>): Promise<void>
  alertAdmins(orderId: string, returnId: string, body: string, metadata?: Record<string, unknown>): Promise<void>
  now(): Date
}

export type EligibilityCode =
  | 'ITEM_NOT_FOUND'
  | 'NOT_YOUR_ITEM'
  | 'NOT_DELIVERED'
  | 'WINDOW_CLOSED'
  | 'RETURN_ALREADY_REQUESTED'
  | 'REFUND_IN_PROGRESS'

export interface Eligibility {
  eligible: boolean
  code?: EligibilityCode
  window_ends_at: string | null
}

const LIVE_PROVIDER_STATUSES: ReadonlySet<string> = new Set(['confirmed', 'in-transit', 'delivered', 'returned'])
const round2 = (value: number) => Math.round(value * 100) / 100

const ELIGIBILITY_MESSAGES: Record<EligibilityCode, string> = {
  ITEM_NOT_FOUND: 'Order item not found',
  NOT_YOUR_ITEM: 'This item does not belong to you',
  NOT_DELIVERED: 'Only delivered items can be returned',
  WINDOW_CLOSED: 'The return window for this item has closed',
  RETURN_ALREADY_REQUESTED: 'A return was already requested for this item',
  REFUND_IN_PROGRESS: 'A refund is already in progress for this item',
}

export function createReturnService(deps: ReturnDeps) {
  async function eligibilityOf(buyerId: string, physicalId: string): Promise<{ item?: ReturnableItem; result: Eligibility }> {
    const item = await deps.loadItem(physicalId)
    if (!item) return { result: { eligible: false, code: 'ITEM_NOT_FOUND', window_ends_at: null } }

    const windowEnds = item.deliveredAt ? returnWindowEndsAt(item.deliveredAt).toISOString() : null
    const blocked = (code: EligibilityCode): { item: ReturnableItem; result: Eligibility } => ({
      item,
      result: { eligible: false, code, window_ends_at: windowEnds },
    })

    if (item.buyerId !== buyerId) return { result: { eligible: false, code: 'NOT_YOUR_ITEM', window_ends_at: null } }
    if (item.timelineStatus !== 'DELIVERED' || !item.deliveredAt) return blocked('NOT_DELIVERED')
    if (!isWithinReturnWindow(item.deliveredAt, deps.now())) return blocked('WINDOW_CLOSED')
    if (item.refundStatus !== 'NONE') return blocked('REFUND_IN_PROGRESS')
    if (await deps.returns.findActiveForItem(physicalId)) return blocked('RETURN_ALREADY_REQUESTED')

    return { item, result: { eligible: true, window_ends_at: windowEnds } }
  }

  return {
    async eligibility(buyerId: string, physicalId: string): Promise<Eligibility> {
      return (await eligibilityOf(buyerId, physicalId)).result
    },

    async request(input: { buyerId: string; physicalId: string; reasonCode: string; reasonText: string }): Promise<ReturnRecord> {
      const reasonText = input.reasonText.trim()
      if (!(RETURN_REASON_CODES as readonly string[]).includes(input.reasonCode)) {
        throw new ValidationError('Validation failed', { reason_code: 'Unknown reason' })
      }
      if (reasonText.length < 10 || reasonText.length > 2000) {
        throw new ValidationError('Validation failed', { reason_text: 'Tell us what went wrong in 10 to 2000 characters' })
      }

      const { item, result } = await eligibilityOf(input.buyerId, input.physicalId)
      if (!result.eligible || !item || !item.deliveredAt) {
        const code = result.code ?? 'ITEM_NOT_FOUND'
        if (code === 'ITEM_NOT_FOUND') throw new NotFoundError('Order item')
        if (code === 'NOT_YOUR_ITEM') throw new ForbiddenError(ELIGIBILITY_MESSAGES[code])
        throw new AppError(ELIGIBILITY_MESSAGES[code], 409, `RETURN_${code}`)
      }

      const { created } = await deps.returns.create({
        orderItemPhysicalId: item.physicalId,
        orderItemId: item.orderItemId,
        orderId: item.orderId,
        buyerId: item.buyerId,
        sellerId: item.sellerId,
        reasonCode: input.reasonCode as ReturnReasonCode,
        reasonText,
        deliveredAt: item.deliveredAt,
      })
      if (!created) throw new AppError(ELIGIBILITY_MESSAGES.RETURN_ALREADY_REQUESTED, 409, 'RETURN_RETURN_ALREADY_REQUESTED')

      await deps
        .alertAdmins(item.orderId, created.id, `A buyer requested a return (${input.reasonCode.toLowerCase().replace(/_/g, ' ')}): ${reasonText}`.slice(0, 300), {
          return_id: created.id,
        })
        .catch(() => undefined)
      await deps.notify([item.sellerId], item.orderId, 'A buyer requested a return for one of your items. An admin will review it.', { return_id: created.id }).catch(() => undefined)
      return created
    },

    async cancelRequest(buyerId: string, returnId: string): Promise<void> {
      const record = await deps.returns.findById(returnId)
      if (!record) throw new NotFoundError('Return')
      if (record.buyerId !== buyerId) throw new ForbiddenError('This return does not belong to you')
      if (!(await deps.returns.transition(returnId, ['REQUESTED'], { status: 'CANCELLED' }))) {
        throw new AppError('Only a return that has not been reviewed can be cancelled', 409, 'RETURN_NOT_CANCELLABLE')
      }
    },

    async review(input: { returnId: string; adminId: string; decision: 'APPROVED' | 'REJECTED'; notes?: string }): Promise<ReturnRecord> {
      const record = await deps.returns.findById(input.returnId)
      if (!record) throw new NotFoundError('Return')

      const moved = await deps.returns.transition(input.returnId, ['REQUESTED'], {
        status: input.decision,
        reviewedBy: input.adminId,
        reviewedAt: deps.now(),
        ...(input.notes ? { adminNotes: input.notes } : {}),
      })
      if (!moved) throw new AppError('This return was already reviewed', 409, 'RETURN_ALREADY_REVIEWED')

      if (input.decision === 'APPROVED') {
        await deps.enqueueBooking(record.id)
        await deps.notify([record.buyerId], record.orderId, 'Your return was approved. We are arranging the pickup; the return shipping cost will be deducted from your refund.', { return_id: record.id }).catch(() => undefined)
        await deps.notify([record.sellerId], record.orderId, 'A return for one of your items was approved and is being shipped back to you.', { return_id: record.id }).catch(() => undefined)
      } else {
        await deps.notify([record.buyerId], record.orderId, `Your return request was declined.${input.notes ? ` Note: ${input.notes}` : ''}`, { return_id: record.id }).catch(() => undefined)
      }
      return { ...record, status: input.decision }
    },

    async retryBooking(returnId: string): Promise<void> {
      const record = await deps.returns.findById(returnId)
      if (!record) throw new NotFoundError('Return')
      if (record.status !== 'BOOKING_FAILED' && record.status !== 'APPROVED') {
        throw new AppError('Only an approved return that failed to book can be retried', 409, 'RETURN_NOT_RETRYABLE')
      }
      await deps.enqueueBooking(record.id)
    },

    async complete(returnId: string): Promise<{ buyerRefund: number; sellerReversal: number; returnShippingCharged: number }> {
      const record = await deps.returns.findById(returnId)
      if (!record) throw new NotFoundError('Return')
      if (record.status !== 'RECEIVED') {
        throw new AppError('A return can only be settled after the seller has received it', 409, 'RETURN_NOT_RECEIVED')
      }

      const item = await deps.loadItem(record.orderItemPhysicalId)
      if (!item) throw new NotFoundError('Order item')

      const settlement = computeReturnSettlement({ lineTotal: item.lineTotal, returnShippingCost: record.returnShippingCost ?? 0 })
      if (!(await deps.returns.claimRefund(record.id, settlement))) {
        throw new AppError('This return was already settled', 409, 'RETURN_ALREADY_SETTLED')
      }

      const reference = `return ${record.id}`
      const sellerBalance = await deps.wallet.balanceOf(record.sellerId)
      try {
        await deps.wallet.debit({
          userId: record.sellerId,
          orderId: record.orderId,
          orderItemId: record.orderItemId,
          amount: settlement.sellerReversal,
          balanceAfter: round2(sellerBalance - settlement.sellerReversal),
          description: `Earnings reversed for returned item (${reference})`,
        })
      } catch (error) {
        await deps.returns.releaseRefund(record.id).catch(() => undefined)
        throw error
      }

      try {
        if (settlement.buyerRefund > 0) {
          const buyerBalance = await deps.wallet.balanceOf(record.buyerId)
          await deps.wallet.credit({
            userId: record.buyerId,
            orderId: record.orderId,
            orderItemId: record.orderItemId,
            amount: settlement.buyerRefund,
            balanceAfter: round2(buyerBalance + settlement.buyerRefund),
            description: `Refund for returned item (${reference}); return shipping of ${settlement.returnShippingCharged} deducted`,
          })
        }
      } catch (error) {
        try {
          const balance = await deps.wallet.balanceOf(record.sellerId)
          await deps.wallet.credit({
            userId: record.sellerId,
            orderId: record.orderId,
            orderItemId: record.orderItemId,
            amount: settlement.sellerReversal,
            balanceAfter: round2(balance + settlement.sellerReversal),
            description: `Earnings restored after a failed return refund (${reference})`,
          })
          await deps.returns.releaseRefund(record.id).catch(() => undefined)
        } catch {
          await deps
            .alertAdmins(record.orderId, record.id, `Return ${record.id} refund failed after the seller was already debited and the debit could not be undone. Reconcile the ledger manually.`, { return_id: record.id })
            .catch(() => undefined)
        }
        throw error
      }

      await deps.markItemRefunded(record.orderItemPhysicalId, settlement.buyerRefund).catch(() => undefined)
      await deps.notify([record.buyerId], record.orderId, `Your return was settled: ${settlement.buyerRefund} refunded after ${settlement.returnShippingCharged} return shipping.`, { return_id: record.id }).catch(() => undefined)
      await deps.notify([record.sellerId], record.orderId, 'A returned item was settled and its earnings were reversed.', { return_id: record.id }).catch(() => undefined)
      return {
        buyerRefund: settlement.buyerRefund,
        sellerReversal: settlement.sellerReversal,
        returnShippingCharged: settlement.returnShippingCharged,
      }
    },

    async handleCarrierPlan(record: ReturnRecord, plan: ShipmentPlan, payload: { event: string; data: Record<string, any> }): Promise<{ status: 'PROCESSED' | 'IGNORED'; outcome: string }> {
      const live = LIVE_PROVIDER_STATUSES.has(String(payload.data['status']))
      const earlier: ReturnStatus[] = ['APPROVED', 'BOOKING', 'BOOKING_FAILED']

      if (live && payload.event.startsWith('shipment.') && earlier.includes(record.status)) {
        const extras = payload.data['extras'] as Record<string, any> | undefined
        await deps.returns.transition(record.id, earlier, {
          status: 'BOOKED',
          lastError: null,
          lastErrorCode: null,
          ...(typeof payload.data['tracking_number'] === 'string' ? { trackingNumber: payload.data['tracking_number'] } : {}),
          ...(typeof extras?.['tracking_url'] === 'string' ? { trackingUrl: extras['tracking_url'] } : {}),
          ...(typeof extras?.['shipping_label_url'] === 'string' ? { labelUrl: extras['shipping_label_url'] } : {}),
        })
      }

      switch (plan.kind) {
        case 'NONE':
          return { status: 'IGNORED', outcome: plan.reason }

        case 'ALERT':
        case 'ADJUSTMENT':
          await deps.alertAdmins(record.orderId, record.id, `Return shipment: ${plan.summary}`, { return_id: record.id, event: payload.event })
          return { status: 'PROCESSED', outcome: 'ADMINS_ALERTED' }

        case 'TRACKING_UPDATED':
          await deps.returns.update(record.id, {
            trackingNumber: plan.change.trackingNumber,
            trackingUrl: plan.change.trackingUrl,
            labelUrl: plan.change.labelUrl,
          })
          return { status: 'PROCESSED', outcome: 'TRACKING_REPLACED' }

        case 'CANCELLED':
          if (['RECEIVED', 'REFUNDED', 'CANCELLED', 'REJECTED'].includes(record.status)) {
            return { status: 'IGNORED', outcome: 'RETURN_ALREADY_SETTLED' }
          }
          await deps.returns.update(record.id, {
            status: 'BOOKING_FAILED',
            lastError: plan.reason.slice(0, 500),
            lastErrorCode: 'CANCELLED_BY_PROVIDER',
          })
          await deps.alertAdmins(record.orderId, record.id, `Terminal cancelled the return shipment: ${plan.reason}`, { return_id: record.id })
          return { status: 'PROCESSED', outcome: 'CANCELLED_BY_PROVIDER' }

        case 'ADVANCE':
          if (plan.target === 'DELIVERED') {
            const moved = await deps.returns.transition(record.id, ['BOOKED', 'IN_TRANSIT', 'BOOKING', 'BOOKING_FAILED', 'APPROVED'], { status: 'RECEIVED' })
            if (!moved) return { status: 'IGNORED', outcome: 'ALREADY_RECEIVED' }
            await deps.alertAdmins(record.orderId, record.id, 'A returned item reached the seller. Review it and settle the return.', { return_id: record.id })
            await deps.notify([record.sellerId], record.orderId, 'A returned item was delivered to you.', { return_id: record.id }).catch(() => undefined)
            return { status: 'PROCESSED', outcome: 'RECEIVED' }
          }
          if (plan.target === 'DELIVERY_FAILED') {
            await deps.alertAdmins(record.orderId, record.id, `The return shipment could not be delivered: ${plan.note}`, { return_id: record.id })
            return { status: 'PROCESSED', outcome: 'RETURN_DELIVERY_FAILED' }
          }
          if (plan.target === 'PICKUP_FAILED') return { status: 'IGNORED', outcome: 'NOT_APPLICABLE' }

          const moved = await deps.returns.transition(record.id, ['BOOKED'], { status: 'IN_TRANSIT' })
          return moved ? { status: 'PROCESSED', outcome: 'IN_TRANSIT' } : { status: 'IGNORED', outcome: 'NO_STATUS_CHANGE' }
      }
    },
  }
}
