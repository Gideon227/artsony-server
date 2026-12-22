import { Router } from 'express'
import { authorize, requireAuth } from '@/middleware/auth.middleware'
import {
  eligibilityValidation,
  handleCancelReturn,
  handleCompleteReturn,
  handleEligibility,
  handleListReturns,
  handleMyReturns,
  handleRequestReturn,
  handleRetryReturnBooking,
  handleReviewReturn,
  listReturnsValidation,
  requestReturnValidation,
  returnIdValidation,
  reviewReturnValidation,
} from '../controllers/return.controller'

const router = Router()

router.use(requireAuth)

router.post('/', requestReturnValidation, handleRequestReturn)
router.get('/mine', handleMyReturns)
router.get('/eligibility/:physicalId', eligibilityValidation, handleEligibility)
router.post('/:returnId/cancel', returnIdValidation, handleCancelReturn)

const admin = authorize(['ADMIN'])

router.get('/admin', admin, listReturnsValidation, handleListReturns)
router.post('/admin/:returnId/review', admin, reviewReturnValidation, handleReviewReturn)
router.post('/admin/:returnId/retry-booking', admin, returnIdValidation, handleRetryReturnBooking)
router.post('/admin/:returnId/complete', admin, returnIdValidation, handleCompleteReturn)

export { router as returnRouter }
