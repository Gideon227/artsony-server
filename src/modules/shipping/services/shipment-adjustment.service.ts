import { AppError, NotFoundError, ValidationError } from '@/common/errors'
import type { AdjustmentRecord } from '../repositories/shipment-adjustment.repository'
import type { ShipmentRecord } from '../repositories/order-shipment.repository'

export interface AdjustmentDeps {
  adjustments: {
    findById(id: string): Promise<AdjustmentRecord | undefined>
    claimSellerCharge(id: string, amountUsd: number): Promise<boolean>
    releaseSellerCharge(id: string): Promise<void>
  }
  shipments: { findById(id: string): Promise<ShipmentRecord | undefined> }
  wallet: {
    balanceOf(userId: string): Promise<number>
    debit(input: { userId: string; orderId: string; amount: number; balanceAfter: number; description: string }): Promise<void>
  }
}

const round2 = (value: number) => Math.round(value * 100) / 100

export function createShipmentAdjustmentService(deps: AdjustmentDeps) {
  return {
    async chargeSeller(input: { adjustmentId: string; amountUsd: number; allowNegative: boolean }): Promise<{ charged: number; sellerId: string }> {
      const amount = round2(input.amountUsd)
      if (!(amount > 0)) throw new ValidationError('Validation failed', { amount_usd: 'amount_usd must be greater than zero' })

      const adjustment = await deps.adjustments.findById(input.adjustmentId)
      if (!adjustment) throw new NotFoundError('Adjustment')
      if (adjustment.chargedToSellerAt) {
        throw new AppError('This adjustment was already charged to the seller', 409, 'ADJUSTMENT_ALREADY_CHARGED')
      }
      if (adjustment.amount <= 0) {
        throw new AppError('Only carrier charges can be passed on to the seller', 409, 'ADJUSTMENT_NOT_CHARGEABLE')
      }

      const shipment = await deps.shipments.findById(adjustment.shipmentId)
      if (!shipment) throw new NotFoundError('Shipment')

      const balance = await deps.wallet.balanceOf(shipment.sellerId)
      if (balance < amount && !input.allowNegative) {
        throw new AppError(
          `The seller's balance (${balance}) does not cover ${amount}`,
          409,
          'INSUFFICIENT_SELLER_BALANCE',
        )
      }

      if (!(await deps.adjustments.claimSellerCharge(adjustment.id, amount))) {
        throw new AppError('This adjustment was already charged to the seller', 409, 'ADJUSTMENT_ALREADY_CHARGED')
      }

      try {
        await deps.wallet.debit({
          userId: shipment.sellerId,
          orderId: shipment.orderId,
          amount,
          balanceAfter: round2(balance - amount),
          description: `Shipping adjustment (${adjustment.kind.replace('_', ' ').toLowerCase()}) for order ${shipment.orderId}`.slice(0, 250),
        })
      } catch (error) {
        await deps.adjustments.releaseSellerCharge(adjustment.id).catch(() => undefined)
        throw error
      }
      return { charged: amount, sellerId: shipment.sellerId }
    },
  }
}
