import type { NextFunction, Request, Response } from 'express'
import { body, param, query, validationResult } from 'express-validator'
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '@/common/errors'
import { toAdminAdjustment, toAdminShipment } from '../lib/admin-dto'
import { orderShipmentRepository, type ShipmentRecord, type ShipmentStatus } from '../repositories/order-shipment.repository'
import { shipmentAdjustmentRepository } from '../repositories/shipment-adjustment.repository'
import { terminalWebhookEventRepository } from '../repositories/terminal-webhook-event.repository'
import { shipmentAdjustmentService, shippingRefundService } from '../shipping-admin.instance'
import { terminal } from '../shipping.shared'

const STATUSES: ShipmentStatus[] = ['PENDING_BOOKING', 'BOOKING', 'BOOKED', 'NEEDS_ADDRESS_FIX', 'AWAITING_FUNDING', 'FAILED', 'CANCELLED']

function assertValid(req: Request): void {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    const fields = Object.fromEntries(errors.array().map((e) => ['path' in e ? e.path : 'field', e.msg]))
    throw new ValidationError('Validation failed', fields)
  }
}

const shipmentIdRule = param('shipmentId').isUUID().withMessage('shipmentId must be a valid UUID')

async function requireShipment(req: Request): Promise<ShipmentRecord> {
  const shipment = await orderShipmentRepository.findById(String(req.params['shipmentId']))
  if (!shipment) throw new NotFoundError('Shipment')
  return shipment
}

function requireTerminalShipmentId(shipment: ShipmentRecord): string {
  if (!shipment.terminalShipmentId) throw new ConflictError('This shipment has not been created with Terminal yet')
  return shipment.terminalShipmentId
}

export const listShipmentsValidation = [
  query('status').optional().isIn(STATUSES).withMessage('Unknown status'),
  query('attention').optional().isBoolean().withMessage('attention must be true or false'),
  query('search').optional().isString().trim().isLength({ max: 60 }),
  query('page').optional().isInt({ min: 1 }).toInt(),
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
]

export async function handleListShipments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const page = Number(req.query['page'] ?? 1)
    const limit = Number(req.query['limit'] ?? 25)
    const result = await orderShipmentRepository.list({
      page,
      limit,
      ...(req.query['status'] ? { status: req.query['status'] as ShipmentStatus } : {}),
      ...(req.query['attention'] === 'true' ? { attentionOnly: true } : {}),
      ...(req.query['search'] ? { search: String(req.query['search']) } : {}),
    })
    res.json({ success: true, data: { items: result.rows.map((row) => toAdminShipment(row)), total: result.total, page, limit } })
  } catch (err) {
    next(err)
  }
}

export const shipmentDetailValidation = [shipmentIdRule]

export async function handleGetShipment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const shipment = await requireShipment(req)
    const [items, adjustments, events] = await Promise.all([
      orderShipmentRepository.listItems(shipment.orderId, shipment.sellerId),
      shipmentAdjustmentRepository.listForShipment(shipment.id),
      shipment.terminalShipmentId
        ? terminalWebhookEventRepository.listForShipment(shipment.terminalShipmentId, 20)
        : Promise.resolve([]),
    ])
    res.json({
      success: true,
      data: {
        ...toAdminShipment(shipment, items),
        items: items.map((item) => ({
          physical_id: item.physicalId,
          order_item_id: item.orderItemId,
          artwork_id: item.artworkId,
          quantity: item.quantity,
          timeline_status: item.timelineStatus,
        })),
        adjustments: adjustments.map(toAdminAdjustment),
        recent_events: events.map((event) => ({
          event: event.event,
          status: event.status,
          outcome: event.outcome,
          received_at: event.receivedAt,
        })),
      },
    })
  } catch (err) {
    next(err)
  }
}

export const refundShippingValidation = [
  shipmentIdRule,
  body('amount').optional().isFloat({ gt: 0 }).toFloat().withMessage('amount must be greater than zero'),
  body('reason').isString().trim().isLength({ min: 1, max: 300 }).withMessage('reason is required (max 300 characters)'),
]

export async function handleRefundShipping(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    if (!req.auth) throw new UnauthorizedError()
    const b = req.body as Record<string, unknown>
    const result = await shippingRefundService.refundShipping({
      shipmentId: String(req.params['shipmentId']),
      reason: String(b['reason']),
      ...(typeof b['amount'] === 'number' ? { amount: b['amount'] } : {}),
    })
    res.json({ success: true, data: { refunded: result.refunded } })
  } catch (err) {
    next(err)
  }
}

export const chargeSellerValidation = [
  param('adjustmentId').isUUID().withMessage('adjustmentId must be a valid UUID'),
  body('amount_usd').isFloat({ gt: 0 }).toFloat().withMessage('amount_usd must be greater than zero'),
  body('allow_negative').optional().isBoolean().toBoolean(),
]

export async function handleChargeSeller(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const b = req.body as Record<string, unknown>
    const result = await shipmentAdjustmentService.chargeSeller({
      adjustmentId: String(req.params['adjustmentId']),
      amountUsd: Number(b['amount_usd']),
      allowNegative: b['allow_negative'] === true,
    })
    res.json({ success: true, data: result })
  } catch (err) {
    next(err)
  }
}

export const hubIssueValidation = [shipmentIdRule, body('reason').optional().isString().trim().isLength({ max: 500 })]

export async function handleHubQuote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const shipment = await requireShipment(req)
    const quote = await terminal.quoteHubIssues(requireTerminalShipmentId(shipment))
    res.json({ success: true, data: quote })
  } catch (err) {
    next(err)
  }
}

export async function handleHubApprove(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const shipment = await requireShipment(req)
    const result = await terminal.approveHubIssues(requireTerminalShipmentId(shipment))
    res.json({ success: true, data: result })
  } catch (err) {
    next(err)
  }
}

export async function handleHubDecline(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const shipment = await requireShipment(req)
    const reason = (req.body as Record<string, unknown>)['reason']
    const result = await terminal.declineHubIssues(
      requireTerminalShipmentId(shipment),
      typeof reason === 'string' && reason ? reason : undefined,
    )
    res.json({ success: true, data: result })
  } catch (err) {
    next(err)
  }
}
