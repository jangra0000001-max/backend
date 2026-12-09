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

const buckets = new Map<string, { count: number; resetAt: number }>()

export function checkRateLimit(
  req: Request,
  key: string,
  maxRequests = 60,
  windowMs = 60_000
): { allowed: boolean; retryAfter: number } {
  const ip =
    String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.ip ||
    'unknown'
  const bucketKey = `${key}:${ip}`
  const now = Date.now()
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
      String(params.req?.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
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
