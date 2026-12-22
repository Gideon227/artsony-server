import type { NextFunction, Request, Response } from 'express'
import { body, param, validationResult } from 'express-validator'
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '@/common/errors'
import { config } from '@/config'
import { enqueueShipmentBooking } from '../jobs/shipment-booking.job'
import { TERMINAL_WEBHOOK_EVENTS } from '../lib/webhook-events'
import { terminal } from '../shipping.shared'
import { orderShipmentRepository } from '../repositories/order-shipment.repository'
import { MAX_QUOTE_ITEMS } from '../shipping.constants'
import { shippingService, type InlineDestination } from '../shipping.instance'

function assertValid(req: Request): void {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    const fields = Object.fromEntries(errors.array().map((e) => ['path' in e ? e.path : 'field', e.msg]))
    throw new ValidationError('Validation failed', fields)
  }
}

const countryRule = (path: string) =>
  body(path).isString().trim().isISO31661Alpha2().withMessage('country_code must be an ISO 3166-1 alpha-2 code')

const textRule = (path: string, max: number) =>
  body(path).isString().trim().isLength({ min: 1, max }).withMessage(`${path} is required (max ${max} characters)`)

export const quoteValidation = [
  body('cart_item_ids')
    .isArray({ min: 1, max: MAX_QUOTE_ITEMS })
    .withMessage(`cart_item_ids must contain between 1 and ${MAX_QUOTE_ITEMS} ids`),
  body('cart_item_ids.*').isUUID().withMessage('Each cart item id must be a valid UUID'),
  body('shipping_address_id').optional().isUUID().withMessage('shipping_address_id must be a valid UUID'),
  body('shipping_address').optional().isObject().withMessage('shipping_address must be an object'),
  body('shipping_address').custom((value: unknown, { req }) => {
    const hasId = Boolean((req.body as Record<string, unknown>)['shipping_address_id'])
    if (hasId === Boolean(value)) throw new Error('Provide either shipping_address_id or shipping_address')
    return true
  }),
  countryRule('shipping_address.country_code').if(body('shipping_address').exists()),
  textRule('shipping_address.state', 100).if(body('shipping_address').exists()),
  textRule('shipping_address.city', 100).if(body('shipping_address').exists()),
  body('shipping_address.postal_code')
    .optional({ values: 'falsy' })
    .isString()
    .trim()
    .isLength({ max: 20 })
    .withMessage('postal_code must be at most 20 characters'),
]

export const validateAddressValidation = [
  countryRule('country_code'),
  textRule('state', 100),
  textRule('city', 100),
  textRule('line1', 200),
  body('line2').optional({ values: 'falsy' }).isString().trim().isLength({ max: 200 }),
  body('postal_code').optional({ values: 'falsy' }).isString().trim().isLength({ max: 20 }),
]

export async function handleQuote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    if (!req.auth) throw new UnauthorizedError()

    const b = req.body as Record<string, unknown>
    const result = await shippingService.quote({
      buyerId: req.auth.sub,
      cartItemIds: b['cart_item_ids'] as string[],
      ...(b['shipping_address_id'] ? { shippingAddressId: String(b['shipping_address_id']) } : {}),
      ...(b['shipping_address'] ? { shippingAddress: b['shipping_address'] as InlineDestination } : {}),
    })
    res.json({ success: true, data: result })
  } catch (err) {
    next(err)
  }
}

export async function handleValidateAddress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    if (!req.auth) throw new UnauthorizedError()

    const b = req.body as Record<string, string | undefined>
    const result = await shippingService.validateAddress({
      countryCode: String(b['country_code']),
      state: String(b['state']),
      city: String(b['city']),
      line1: String(b['line1']),
      ...(b['line2'] ? { line2: b['line2'] } : {}),
      ...(b['postal_code'] ? { postalCode: b['postal_code'] } : {}),
    })
    res.json({ success: true, data: result })
  } catch (err) {
    next(err)
  }
}

export const retryBookingValidation = [param('shipmentId').isUUID().withMessage('shipmentId must be a valid UUID')]

const RETRYABLE_STATUSES = new Set(['PENDING_BOOKING', 'NEEDS_ADDRESS_FIX', 'AWAITING_FUNDING', 'FAILED'])

export async function handleRetryBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const shipment = await orderShipmentRepository.findById(String(req.params['shipmentId']))
    if (!shipment) throw new NotFoundError('Shipment')
    if (!RETRYABLE_STATUSES.has(shipment.status)) {
      throw new ConflictError(`A ${shipment.status.toLowerCase().replace(/_/g, ' ')} shipment cannot be retried`)
    }
    await enqueueShipmentBooking(shipment.id)
    res.status(202).json({ success: true, data: { shipment_id: shipment.id, status: shipment.status } })
  } catch (err) {
    next(err)
  }
}

export const registerWebhookValidation = [
  body('url')
    .isString()
    .trim()
    .isURL({ protocols: ['https'], require_protocol: true, require_tld: false })
    .withMessage('url must be a public https URL'),
]

export async function handleRegisterWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertValid(req)
    const result = await terminal.createWebhook({
      name: 'Artsony shipment updates',
      active: true,
      events: TERMINAL_WEBHOOK_EVENTS,
      live: config.terminal.environment === 'live',
      url: String((req.body as Record<string, unknown>)['url']),
    })
    res.status(201).json({ success: true, data: { environment: config.terminal.environment, webhook: result } })
  } catch (err) {
    next(err)
  }
}
