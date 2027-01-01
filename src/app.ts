import express from 'express'
import helmet from 'helmet'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import morgan from 'morgan'
import hpp from 'hpp'
import mongoSanitize from 'express-mongo-sanitize'
import { createTrustedProxyMiddleware } from '@/middleware/trusted-proxy.middleware'

// Modules
import { authRouter } from './modules/auth/auth.router'
import { userRouter } from './modules/user/user.router'
import { sellerRouter } from './modules/seller/routes/seller.routes'
import { artworkRouter } from './modules/artwork/routes/artwork.routes'
import { cartRouter } from './modules/cart/routes/cart.routes'
import { orderRouter } from './modules/order/routes/order.routes'
import { deliveryRouter } from './modules/delivery/routes/delivery.routes'
import { uploadRouter } from './modules/upload/routes/upload.routes'
import { activationUploadRouter } from './modules/order/routes/activation-upload.routes'
import { messagingRouter } from './modules/messaging/routes/messaging.router'
import { notificationRouter } from './modules/messaging/routes/notification.router'
import { physicalOrderRouter } from './modules/order/routes/physical-order.routes'
import { shippingAddressRouter } from './modules/shipping-address/routes/shipping-address.routes'
import { shippingRouter } from './modules/shipping/routes/shipping.routes'
import { returnRouter } from './modules/shipping/routes/return.routes'
import { walletRouter } from './modules/wallet/routes/wallet.routes'
import { reviewRouter } from './modules/review/routes/review.routes'
import { analyticsRouter } from './modules/analytics/routes/analytics.routes'
import { followRouter } from './modules/follow/routes/follow.route'
import { blockRouter } from './modules/block/routes/block.routes'
import { commentRouter } from './modules/comments/routes/comment.route'
import { moodboardRouter } from './modules/moodboards/routes/moodboard.routes'


// Middleware & Config
import { errorHandler, notFoundHandler } from './middleware/error.middleware'
import { apiRateLimit, terminalWebhookRateLimit } from './middleware/rate-limit.middleware'
import { handleTerminalWebhook } from './modules/shipping/controllers/terminal-webhook.controller'
import { requireAuth, requireOnboarded } from './middleware/auth.middleware'
import { config } from './config'

export function createApp() {
  const app = express()

  // ── Security headers ───────────────────────────────────────────────────────
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'", 'wss:'],   // wss: required for WebSocket upgrade
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
    hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
    noSniff: true,
    xssFilter: true,
    referrerPolicy:  { policy: 'strict-origin-when-cross-origin' },
  }))

  // ── CORS ───────────────────────────────────────────────────────────────────
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin || origin === config.app.frontendUrl) return cb(null, true)
      cb(new Error('Not allowed by CORS'))
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
    maxAge: 86_400,
  }))

  // ── Body parsing ───────────────────────────────────────────────────────────
  // Terminal signs the exact bytes it sends, so this route needs the raw body and
  // must be registered before the JSON parser consumes it.
  app.post(
    '/api/webhooks/terminal',
    terminalWebhookRateLimit,
    express.raw({ type: 'application/json', limit: '1mb' }),
    handleTerminalWebhook,
  )

   // ── Meta (Facebook / WhatsApp) Webhook ─────────────────────────────────────
  // 1. Verification endpoint (Meta calls this when you click "Verify and Save")
  app.get('/api/webhooks/meta', (req, res) => {
    const mode = req.query['hub.mode']
    const token = req.query['hub.verify_token']
    const challenge = req.query['hub.challenge']

    const verifyToken = process.env['META_VERIFY_TOKEN'] || 'my_meta_webhook_secret_2027'

    if (mode === 'subscribe' && token === verifyToken) {
      return res.status(200).send(String(challenge))
    }

    return res.sendStatus(403)
  })

  // 2. Event receiver endpoint (Meta sends real-time events here after verification)
  app.post(
    '/api/webhooks/meta',
    express.json({ limit: '1mb' }),
    (req, res) => {
      console.log('Meta webhook payload:', JSON.stringify(req.body, null, 2))
      // Meta requires a 200 OK within 20 seconds or it will retry
      res.sendStatus(200)
    },
  )

  app.use(express.json({ limit: '10kb' })) // Limit body size — prevent DoS
  app.use(express.urlencoded({ extended: true, limit: '10kb' }))
  app.use(cookieParser())

  // ── Request sanitisation ───────────────────────────────────────────────────
  app.use(mongoSanitize()) // Prevent NoSQL injection via $ operators
  app.use(hpp()) // Prevent HTTP parameter pollution

  // ── Logging ────────────────────────────────────────────────────────────────
  if (config.env !== 'test') {
    app.use(morgan(config.env === 'production' ? 'combined' : 'dev'))
  }

  // ── Trust proxy (Nginx / load balancer) ────────────────────────────────────
  app.set('trust proxy', 1)
  app.use(createTrustedProxyMiddleware(config.proxy.sharedSecret))

  // ── Health ─────────────────────────────────────────────────────────────────
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', ts: new Date().toISOString() })
  })

  // ── Routes ─────────────────────────────────────────────────────────────────
  app.use('/api', apiRateLimit) // Applies rate limiting to all /api routes defined below
  
  app.use('/api/auth', authRouter)
  app.use('/api/users', userRouter)
  app.use('/api/seller-registrations', sellerRouter)
  app.use('/api/artworks', artworkRouter)
  app.use('/api/cart', cartRouter)
  app.use('/api/orders', orderRouter)
  app.use('/api/delivery', deliveryRouter)
  app.use('/api/shipping', shippingRouter)
  app.use('/api/returns', returnRouter)
  app.use('/api/upload', uploadRouter)
  app.use('/api/activation-uploads', activationUploadRouter)
  app.use('/api/conversations', messagingRouter)
  app.use('/api/notifications', notificationRouter)
  app.use('/api/physical-orders', physicalOrderRouter)
  app.use('/api/shipping-addresses', shippingAddressRouter)
  app.use('/api/wallet', walletRouter)
  app.use('/api/reviews', reviewRouter)
  app.use('/api/analytics', analyticsRouter)
  app.use('/api/follows', followRouter)
  app.use('/api/blocks', blockRouter)
  app.use('/api/comments', commentRouter)
  app.use('/api/moodboards', moodboardRouter)

  // Note: In any specific router that needs onboarding protection, import and use:
  // router.use(requireAuth, requireOnboarded)

  // ── Fallthrough ────────────────────────────────────────────────────────────
  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}