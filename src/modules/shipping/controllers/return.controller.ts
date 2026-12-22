import type { NextFunction, Request, Response } from 'express'
import { body, param, query, validationResult } from 'express-validator'
import { UnauthorizedError, ValidationError } from '@/common/errors'
import { toReturnDto } from '../lib/return-dto'
import { RETURN_REASON_CODES } from '../lib/return-policy'
import { orderReturnRepository, type ReturnStatus } from '../repositories/order-return.repository'
import { returnService } from '../return.instance'

const STATUSES: ReturnStatus[] = ['REQUESTED', 'APPROVED', 'REJECTED', 'BOOKING', 'BOOKING_FAILED', 'BOOKED', 'IN_TRANSIT', 'RECEIVED', 'REFUNDED', 'CANCELLED']

function assertValid(req: Request): void {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    const fields = Object.fromEntries(errors.array().map((e) => ['path' in e ? e.path : 'field', e.msg]))
    throw new ValidationError('Validation failed', fields)
  }
}

function userId(req: Request): string {
  if (!req.auth) throw new UnauthorizedError()
  return req.auth.sub
}

const returnIdRule = param('returnId').isUUID().withMessage('returnId must be a valid UUID')

export const requestReturnValidation = [
  body('physical_id').isUUID().withMessage('physical_id must be a valid UUID'),
  body('reason_code').isIn([...RETURN_REASON_CODES]).withMessage('Unknown reason'),
  body('reason_text').isString().trim().isLength({ min: 10, max: 2000 }).withMessage('Tell us what went wrong in 10 to 2000 characters'),
]

export async function handleRequestReturn(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const b = req.body as Record<string, unknown>
    const record = await returnService.request({
      buyerId: userId(req),
      physicalId: String(b['physical_id']),
      reasonCode: String(b['reason_code']),
      reasonText: String(b['reason_text']),
    })
    res.status(201).json({ success: true, data: toReturnDto(record) })
  } catch (err) {
    next(err)
  }
}

export async function handleMyReturns(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const records = await orderReturnRepository.listForBuyer(userId(req))
    res.json({ success: true, data: records.map((record) => toReturnDto(record)) })
  } catch (err) {
    next(err)
  }
}

export const eligibilityValidation = [param('physicalId').isUUID().withMessage('physicalId must be a valid UUID')]

export async function handleEligibility(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    res.json({ success: true, data: await returnService.eligibility(userId(req), String(req.params['physicalId'])) })
  } catch (err) {
    next(err)
  }
}

export const returnIdValidation = [returnIdRule]

export async function handleCancelReturn(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    await returnService.cancelRequest(userId(req), String(req.params['returnId']))
    res.json({ success: true })
  } catch (err) {
    next(err)
  }
}

export const listReturnsValidation = [
  query('status').optional().isIn(STATUSES).withMessage('Unknown status'),
  query('page').optional().isInt({ min: 1 }).toInt(),
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
]

export async function handleListReturns(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const page = Number(req.query['page'] ?? 1)
    const limit = Number(req.query['limit'] ?? 25)
    const result = await orderReturnRepository.list({
      page,
      limit,
      ...(req.query['status'] ? { status: req.query['status'] as ReturnStatus } : {}),
    })
    res.json({ success: true, data: { items: result.rows.map((row) => toReturnDto(row, { admin: true })), total: result.total, page, limit } })
  } catch (err) {
    next(err)
  }
}

export const reviewReturnValidation = [
  returnIdRule,
  body('decision').isIn(['APPROVED', 'REJECTED']).withMessage('decision must be APPROVED or REJECTED'),
  body('notes').optional({ values: 'falsy' }).isString().trim().isLength({ max: 1000 }),
]

export async function handleReviewReturn(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const b = req.body as Record<string, unknown>
    const record = await returnService.review({
      returnId: String(req.params['returnId']),
      adminId: userId(req),
      decision: b['decision'] as 'APPROVED' | 'REJECTED',
      ...(typeof b['notes'] === 'string' && b['notes'] ? { notes: b['notes'] } : {}),
    })
    res.json({ success: true, data: toReturnDto(record, { admin: true }) })
  } catch (err) {
    next(err)
  }
}

export async function handleRetryReturnBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    await returnService.retryBooking(String(req.params['returnId']))
    res.status(202).json({ success: true })
  } catch (err) {
    next(err)
  }
}

export async function handleCompleteReturn(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const result = await returnService.complete(String(req.params['returnId']))
    res.json({
      success: true,
      data: {
        buyer_refund: result.buyerRefund,
        seller_reversal: result.sellerReversal,
        return_shipping_charged: result.returnShippingCharged,
      },
    })
  } catch (err) {
    next(err)
  }
}
