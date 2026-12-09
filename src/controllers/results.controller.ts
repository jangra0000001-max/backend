import type { Response } from 'express'
import { catchAsync } from '../utils/catchAsync'
import { AuthedRequest, logAudit } from '../middleware/auth'
import { getQuickResultsConsole, saveQuickResult } from '../services/results.service'

export const listQuickResults = catchAsync(async (req: AuthedRequest, res: Response) => {
  const dateParam = req.query.date ? String(req.query.date) : undefined
  const data = await getQuickResultsConsole(dateParam)
  res.json({ success: true, data })
})

export const upsertQuickResult = catchAsync(async (req: AuthedRequest, res: Response) => {
  const result = await saveQuickResult(req.body || {})
  await logAudit({
    username: req.user!.username,
    action: 'UPDATE',
    entity: 'daily_results',
    entityId: result.saved?.id,
    summary: `${result.game.name} (${result.resultDate}) = ${result.normalizedNum} [${result.mode}]`,
    req,
  })
  res.json({
    success: true,
    data: result.saved,
    message: result.message,
  })
})
