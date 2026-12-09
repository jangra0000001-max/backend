import { pathToFileURL } from 'node:url'
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { connectDb } from './db'
import publicRouter from './routes/public'
import adminRouter from './routes/admin'

const app = express()
const PORT = Number(process.env.PORT || 5001)

const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:3001')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)

app.use(helmet({ crossOriginResourcePolicy: false }))
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin) || origin.startsWith('http://localhost:')) {
        cb(null, true)
        return
      }
      cb(null, true)
    },
    credentials: true,
  })
)
app.use(express.json({ limit: '2mb' }))

app.get('/health', async (_req, res) => {
  try {
    await connectDb()
    res.json({ ok: true, database: 'mongodb', status: 'healthy' })
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || 'DB unhealthy' })
  }
})

app.use('/api', publicRouter)
app.use('/api', adminRouter)

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled backend error:', err)
  res.status(500).json({ success: false, error: err?.message || 'Internal Server Error' })
})

export function startServer() {
  return connectDb()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`A7SATTA standalone MongoDB backend listening on http://localhost:${PORT}`)
      })
    })
    .catch((err) => {
      console.error('Failed to start backend server:', err)
      process.exit(1)
    })
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isEntrypoint) {
  startServer()
}

export default app
