import { pathToFileURL } from 'node:url'
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { connectDb } from './db'
import { rejectMongoOperators } from './middleware/auth'
import { errorHandler } from './middleware/error'
import { logger, requestLogger } from './utils/logger'
import publicRouter from './routes/public'
import adminRouter from './routes/admin'

const app = express()
const PORT = Number(process.env.PORT || 5001)

const allowedOrigins = (
  process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:3001'
)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true
  if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) return true
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true
  // Allow configured suffix patterns like *.vercel.app if explicitly added to ALLOWED_ORIGINS
  for (const rule of allowedOrigins) {
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1) // ".vercel.app"
      try {
        const host = new URL(origin).hostname
        if (host.endsWith(suffix)) return true
      } catch {
        return false
      }
    }
  }
  return false
}

app.use(helmet({ crossOriginResourcePolicy: false }))
app.use(
  cors({
    origin: (origin, cb) => {
      cb(null, isOriginAllowed(origin))
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'If-None-Match'],
    exposedHeaders: ['ETag', 'Retry-After'],
  })
)
app.use(express.json({ limit: '1mb' }))
app.use(requestLogger)
app.use('/api', (req, res, next) => {
  const requiredSecret = process.env.INTERNAL_PROXY_SECRET
  if (requiredSecret && req.headers['x-internal-proxy-secret'] !== requiredSecret) {
    res.status(403).json({ success: false, error: 'Forbidden: Direct API access is disabled' })
    return
  }
  next()
})
app.use('/api', rejectMongoOperators)

app.get('/health', async (_req, res) => {
  try {
    await connectDb()
    res.json({ ok: true, database: 'mongodb', status: 'healthy' })
  } catch (err: any) {
    res.status(500).json({
      ok: false,
      error:
        process.env.NODE_ENV === 'production' ? 'DB unhealthy' : err?.message || 'DB unhealthy',
    })
  }
})

app.use('/api', publicRouter)
app.use('/api', adminRouter)

app.use(errorHandler)

export function startServer() {
  return connectDb()
    .then(() => {
      app.listen(PORT, () => {
        logger.info('backend_started', { port: PORT })
      })
    })
    .catch((err) => {
      logger.error('backend_start_failed', { error: err?.message || String(err) })
      process.exit(1)
    })
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isEntrypoint) {
  startServer()
}

export default app
