import crypto from 'node:crypto'
import type { Request, Response } from 'express'

interface CacheEntry<T = any> {
  value: T
  etag: string
  expiresAt: number
  version: number
}

const MAX_CACHE_ENTRIES = 500
const store = new Map<string, CacheEntry>()
let globalVersion = 1
let configVersion = 1

export function getCacheVersion(): number {
  return globalVersion
}

export function getConfigVersion(): number {
  return configVersion
}

export function computeETag(payload: unknown): string {
  const hash = crypto
    .createHash('sha1')
    .update(typeof payload === 'string' ? payload : JSON.stringify(payload))
    .digest('base64url')
    .slice(0, 16)
  return `"v${globalVersion}-${hash}"`
}

export function getCached<T = any>(key: string, nowMs = Date.now()): CacheEntry<T> | null {
  const entry = store.get(key)
  if (!entry) return null
  if (entry.version !== globalVersion || entry.expiresAt <= nowMs) {
    store.delete(key)
    return null
  }
  // Refresh LRU position
  store.delete(key)
  store.set(key, entry)
  return entry as CacheEntry<T>
}

export function setCached<T = any>(
  key: string,
  value: T,
  ttlMs: number,
  nowMs = Date.now()
): CacheEntry<T> {
  const safeTtl = Math.max(250, Math.min(ttlMs, 300_000))
  const entry: CacheEntry<T> = {
    value,
    etag: computeETag(value),
    expiresAt: nowMs + safeTtl,
    version: globalVersion,
  }
  if (store.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = store.keys().next().value
    if (oldestKey !== undefined) store.delete(oldestKey)
  }
  store.set(key, entry)
  return entry
}

/**
 * Instant on-demand cache invalidation called whenever an admin publishes,
 * edits, or deletes results, games, khaiwals, config, blogs, FAQs, or pages.
 */
export function invalidatePublicCache(options?: { configChanged?: boolean }): number {
  globalVersion += 1
  if (options?.configChanged) {
    configVersion += 1
  }
  store.clear()
  return globalVersion
}

export function sendCachedJson(
  req: Request,
  res: Response,
  entry: CacheEntry,
  maxAgeSeconds = 5,
  swrSeconds = 25
): void {
  res.setHeader('ETag', entry.etag)
  res.setHeader(
    'Cache-Control',
    `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${swrSeconds}`
  )
  const incomingTag = String(req.headers['if-none-match'] || '').trim()
  if (incomingTag && (incomingTag === entry.etag || incomingTag === `W/${entry.etag}`)) {
    res.status(304).end()
    return
  }
  res.json(entry.value)
}

export function getCacheStats() {
  return {
    entries: store.size,
    version: globalVersion,
    configVersion,
  }
}
