import type { Request, Response } from 'express'
import { catchAsync } from '../utils/catchAsync'
import { getISTDateISO } from '../utils/ist'
import { getCached, sendCachedJson, setCached } from '../utils/cache'
import { toSlug } from '../utils/validation'
import {
  buildFullPortalPayload,
  buildLivePortalPayload,
  buildMonthlyChartPayload,
} from '../services/portal.service'

export const getLivePortal = catchAsync(async (req: Request, res: Response) => {
  const now = new Date()
  const todayIST = getISTDateISO(0, now)
  const cacheKey = `portal:live:${todayIST}`
  const cached = getCached(cacheKey, now.getTime())
  if (cached) {
    sendCachedJson(req, res, cached, 3, 15)
    return
  }
  const { payload, ttlMs } = await buildLivePortalPayload(now)
  const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
  sendCachedJson(req, res, entry, 3, 15)
})

export const getFullPortal = catchAsync(async (req: Request, res: Response) => {
  const now = new Date()
  const todayIST = getISTDateISO(0, now)
  const cacheKey = `portal:full:${todayIST}`
  const cached = getCached(cacheKey, now.getTime())
  if (cached) {
    sendCachedJson(req, res, cached, 5, 25)
    return
  }
  const { payload, ttlMs } = await buildFullPortalPayload(now)
  const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
  sendCachedJson(req, res, entry, 5, 25)
})

export const getMonthlyChart = catchAsync(async (req: Request, res: Response) => {
  const now = new Date()
  const todayIST = getISTDateISO(0, now)
  const defaultYear = parseInt(todayIST.slice(0, 4), 10)
  const defaultMonth = parseInt(todayIST.slice(5, 7), 10)
  const month = parseInt(String(req.query.month || defaultMonth), 10)
  const year = parseInt(String(req.query.year || defaultYear), 10)
  const gameSlugFilter = req.query.game ? toSlug(String(req.query.game)) : ''

  const cacheKey = `charts:monthly:${year}:${month}:${gameSlugFilter || 'all'}:${todayIST}`
  const cached = getCached(cacheKey, now.getTime())
  if (cached) {
    sendCachedJson(req, res, cached, 10, 50)
    return
  }
  const { payload, ttlMs } = await buildMonthlyChartPayload(month, year, gameSlugFilter, now)
  const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
  sendCachedJson(req, res, entry, 10, 50)
})
