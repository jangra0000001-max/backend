import type { NextFunction, Request, Response } from 'express'
import { ApiError } from '../utils/ApiError'
import { logger } from '../utils/logger'

export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ApiError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message,
      ...(err.extra || {}),
    })
    return
  }

  // Malformed JSON body
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({ success: false, error: 'Invalid JSON request body' })
    return
  }

  // MongoDB duplicate key
  if (err?.code === 11000) {
    res.status(409).json({ success: false, error: 'A record with that unique key already exists' })
    return
  }

  logger.error('unhandled_error', {
    method: req.method,
    path: req.path,
    error: err?.message || String(err),
  })

  const message =
    process.env.NODE_ENV === 'production'
      ? 'Internal Server Error'
      : err?.message || 'Internal Server Error'
  res.status(500).json({ success: false, error: message })
}
