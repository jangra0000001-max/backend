import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { COLLECTIONS, connectDb } from '../db'

export interface AuthUser {
  userId: string
  username: string
  role: string
}

export interface AuthedRequest extends Request {
  user?: AuthUser
}

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET must be set in production')
    }
    return 'dev-insecure-fallback-jwt-secret-change-me'
  }
  return secret
}

const MAX_RATE_LIMIT_BUCKETS = 10_000
const buckets = new Map<string, { count: number; resetAt: number }>()

function pruneExpiredBuckets(now: number) {
  if (buckets.size < 500) return
  for (const [k, v] of buckets.entries()) {
    if (v.resetAt <= now) buckets.delete(k)
  }
  while (buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
    const oldest = buckets.keys().next().value
    if (oldest === undefined) break
    buckets.delete(oldest)
  }
}

export function clearRateLimitBuckets() {
  buckets.clear()
}

export function checkRateLimit(
  req: Request,
  key: string,
  maxRequests = 60,
  windowMs = 60_000
): { allowed: boolean; retryAfter: number } {
  const ip =
    String(req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim() ||
    req.ip ||
    'unknown'
  const bucketKey = `${key}:${ip}`
  const now = Date.now()
  pruneExpiredBuckets(now)

  const existing = buckets.get(bucketKey)
  if (!existing || existing.resetAt <= now) {
    buckets.set(bucketKey, { count: 1, resetAt: now + windowMs })
    return { allowed: true, retryAfter: 0 }
  }
  existing.count += 1
  if (existing.count > maxRequests) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) }
  }
  return { allowed: true, retryAfter: 0 }
}

export function createRateLimiter(key: string, maxRequests = 120, windowMs = 60_000) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rate = checkRateLimit(req, key, maxRequests, windowMs)
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfter))
      res.status(429).json({
        success: false,
        error: 'Too many requests. Please slow down and try again shortly.',
      })
      return
    }
    next()
  }
}

function hasUnsafeMongoKey(obj: unknown, depth = 0): boolean {
  if (!obj || typeof obj !== 'object' || depth > 8) return false
  if (Array.isArray(obj)) {
    return obj.some((item) => hasUnsafeMongoKey(item, depth + 1))
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (k.startsWith('$') || k.includes('.')) return true
    if (hasUnsafeMongoKey(v, depth + 1)) return true
  }
  return false
}

/**
 * Blocks MongoDB NoSQL injection operator payloads (e.g. `{ "$ne": "" }` or `{ "$gt": "" }`)
 * in JSON bodies and query parameters.
 */
export function rejectMongoOperators(req: Request, res: Response, next: NextFunction): void {
  if (hasUnsafeMongoKey(req.body) || hasUnsafeMongoKey(req.query)) {
    res.status(400).json({
      success: false,
      error: 'Invalid request payload: disallowed operator keys detected',
    })
    return
  }
  next()
}

export function extractTokenUser(req: Request): AuthUser | null {
  const header = req.headers.authorization || ''
  if (!header.startsWith('Bearer ')) return null
  const token = header.slice(7).trim()
  if (!token) return null
  try {
    return jwt.verify(token, getJwtSecret()) as AuthUser
  } catch {
    return null
  }
}

export function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  const user = extractTokenUser(req)
  if (!user) {
    res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid token' })
    return
  }
  if (user.role !== 'admin') {
    res.status(403).json({ success: false, error: 'Forbidden: Admin privileges required' })
    return
  }
  req.user = user
  next()
}

export async function logAudit(params: {
  username: string
  action: 'CREATE' | 'UPDATE' | 'DELETE' | 'LOGIN' | 'REORDER'
  entity: string
  entityId?: string
  summary: string
  req?: Request
}): Promise<void> {
  try {
    const db = await connectDb()
    const ip =
      String(params.req?.headers['x-forwarded-for'] || '')
        .split(',')[0]
        .trim() ||
      params.req?.ip ||
      'system'
    await db.collection(COLLECTIONS.AUDIT_LOGS).insertOne({
      username: params.username,
      action: params.action,
      entity: params.entity,
      entity_id: params.entityId || null,
      summary: params.summary,
      ip,
      created_at: new Date(),
    })
  } catch (err) {
    console.warn('Audit log write skipped:', (err as Error)?.message)
  }
}
