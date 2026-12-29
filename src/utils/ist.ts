const IST_OFFSET_MS = 330 * 60 * 1000

export function getISTParts(baseDate: Date = new Date()) {
  const ist = new Date(baseDate.getTime() + IST_OFFSET_MS)
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth() + 1,
    day: ist.getUTCDate(),
    hour: ist.getUTCHours(),
    minute: ist.getUTCMinutes(),
    second: ist.getUTCSeconds(),
  }
}

export function getISTDateISO(offsetDays = 0, baseDate: Date = new Date()): string {
  const ist = new Date(baseDate.getTime() + IST_OFFSET_MS + offsetDays * 86_400_000)
  const y = ist.getUTCFullYear()
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0')
  const d = String(ist.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function isValidISODate(dateStr: string | null | undefined): boolean {
  if (typeof dateStr !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim())
  if (!match) return false
  const [, yStr, mStr, dStr] = match
  const y = Number(yStr)
  const m = Number(mStr)
  const d = Number(dStr)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function normalizeTime24h(timeStr: string | null | undefined): string | null {
  if (typeof timeStr !== 'string') return null
  const clean = timeStr.trim()
  if (!clean) return null
  const match24 = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(clean)
  if (match24) {
    const h = Number(match24[1])
    const m = Number(match24[2])
    const s = Number(match24[3] || 0)
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59 && s >= 0 && s <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    }
    return null
  }
  const match12 = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(clean)
  if (match12) {
    let h = Number(match12[1])
    const m = Number(match12[2])
    const period = match12[3].toUpperCase()
    if (h < 1 || h > 12 || m < 0 || m > 59) return null
    if (period === 'AM' && h === 12) h = 0
    if (period === 'PM' && h !== 12) h += 12
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`
  }
  return null
}

export function formatTime12h(timeStr: string | null | undefined): string {
  if (typeof timeStr !== 'string' || !timeStr.trim()) return '--'
  const m = /^(\d{1,2}):(\d{2})/.exec(timeStr.trim())
  if (!m) return timeStr
  const h24 = Number(m[1])
  const min = m[2]
  if (Number.isNaN(h24) || h24 < 0 || h24 > 23) return timeStr
  const period = h24 >= 12 ? 'PM' : 'AM'
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12
  return `${h12}:${min} ${period}`
}

export function computeISTPublishAtISO(
  resultDateISO: string,
  timeStr: string | null | undefined
): string {
  const [y, m, d] = resultDateISO.split('-').map(Number)
  const normTime = normalizeTime24h(timeStr) || '00:00:00'
  const [hh, mm, ss] = normTime.split(':').map(Number)
  const utcMs = Date.UTC(y, m - 1, d, hh, mm, ss) - IST_OFFSET_MS
  return new Date(utcMs).toISOString()
}

export function normalizeTwoDigitNumber(value: unknown): string | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'object'
  ) {
    return null
  }
  if (typeof value === 'number' && (!Number.isFinite(value) || !Number.isInteger(value))) {
    return null
  }
  const str = String(value).trim()
  if (!str || str === '-' || str === '--') return null
  if (!/^\d{1,2}$/.test(str)) return null
  const num = Number(str)
  if (Number.isNaN(num) || num < 0 || num > 99) return null
  return String(num).padStart(2, '0')
}

export function isResultPubliclyVisible(
  row: Record<string, any> | null | undefined,
  now: Date = new Date()
): boolean {
  if (!row) return false
  if (row.status !== 'published') return false
  if (!normalizeTwoDigitNumber(row.result_number)) return false
  // Fail-closed: never leak records missing a valid publish_at timestamp
  if (!row.publish_at) return false
  const publishMs = new Date(row.publish_at).getTime()
  if (Number.isNaN(publishMs)) return false
  return publishMs <= now.getTime()
}

const IST_NOON_MS = 12 * 60 * 60 * 1000

/**
 * Returns true when the current IST wall-clock time is strictly before 12:00:00 PM (00:00–11:59:59 IST).
 * Used to keep late-night published results (e.g. GALI at 11:50 PM / 12:20 AM) visible in the
 * hero highlight until noon IST before flipping to WAIT.
 */
export function isBeforeISTNoon(now: Date = new Date()): boolean {
  return getISTParts(now).hour < 12
}

/**
 * Computes how many milliseconds remain until the next scheduled result reveal,
 * IST noon cutoff (12:00:00 PM IST), or IST midnight rollover (00:00:00 IST),
 * so public caches expire at the exact millisecond a new result or state transition occurs.
 */
export function computeSmartCacheTtlMs(
  rows: Array<Record<string, any>>,
  defaultTtlMs = 30_000,
  now: Date = new Date()
): number {
  const nowMs = now.getTime()
  const istNowMs = nowMs + IST_OFFSET_MS
  const msIntoISTDay = ((istNowMs % 86_400_000) + 86_400_000) % 86_400_000
  const msUntilMidnight = 86_400_000 - msIntoISTDay
  const msUntilNextBoundary =
    msIntoISTDay < IST_NOON_MS ? IST_NOON_MS - msIntoISTDay : msUntilMidnight

  let minDelay = Math.min(defaultTtlMs, Math.max(250, msUntilNextBoundary))

  for (const r of rows) {
    if (r?.status !== 'published' || !r?.publish_at) continue
    const publishMs = new Date(r.publish_at).getTime()
    if (!Number.isNaN(publishMs) && publishMs > nowMs) {
      const delta = publishMs - nowMs
      if (delta < minDelay) {
        minDelay = Math.max(250, delta)
      }
    }
  }

  return minDelay
}
