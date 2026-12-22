import { Router } from 'express'
import { authorize, requireAuth } from '@/middleware/auth.middleware'
import { shippingRateLimit } from '@/middleware/rate-limit.middleware'
import {
  chargeSellerValidation,
  handleChargeSeller,
  handleGetShipment,
  handleHubApprove,
  handleHubDecline,
  handleHubQuote,
  handleListShipments,
  handleRefundShipping,
  hubIssueValidation,
  listShipmentsValidation,
  refundShippingValidation,
  shipmentDetailValidation,
} from '../controllers/shipping-admin.controller'
import {
  handleQuote,
  handleRegisterWebhook,
  handleRetryBooking,
  handleValidateAddress,
  quoteValidation,
  registerWebhookValidation,
  retryBookingValidation,
  validateAddressValidation,
} from '../controllers/shipping.controller'

const router = Router()

router.use(requireAuth, shippingRateLimit)

router.post('/quote', quoteValidation, handleQuote)
router.post('/validate-address', validateAddressValidation, handleValidateAddress)
const admin = authorize(['ADMIN'])

router.get('/admin/shipments', admin, listShipmentsValidation, handleListShipments)
router.get('/admin/shipments/:shipmentId', admin, shipmentDetailValidation, handleGetShipment)
router.post('/admin/shipments/:shipmentId/refund-shipping', admin, refundShippingValidation, handleRefundShipping)
router.get('/admin/shipments/:shipmentId/hub-issues/quote', admin, hubIssueValidation, handleHubQuote)
router.post('/admin/shipments/:shipmentId/hub-issues/approve', admin, hubIssueValidation, handleHubApprove)
router.post('/admin/shipments/:shipmentId/hub-issues/decline', admin, hubIssueValidation, handleHubDecline)
router.post('/admin/adjustments/:adjustmentId/charge-seller', admin, chargeSellerValidation, handleChargeSeller)
router.post('/admin/webhook/register', authorize(['ADMIN']), registerWebhookValidation, handleRegisterWebhook)
router.post('/admin/shipments/:shipmentId/retry', authorize(['ADMIN']), retryBookingValidation, handleRetryBooking)

export { router as shippingRouter }
