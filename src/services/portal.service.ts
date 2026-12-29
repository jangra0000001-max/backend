import { COLLECTIONS, connectDb, serializeDoc, serializeGame } from '../db'
import {
  computeSmartCacheTtlMs,
  formatTime12h,
  getISTDateISO,
  isBeforeISTNoon,
  isResultPubliclyVisible,
  normalizeTwoDigitNumber,
} from '../utils/ist'
import { getCacheVersion, getConfigVersion } from '../utils/cache'
import { toSlug } from '../utils/validation'
import { ApiError } from '../utils/ApiError'

export function enrichGamesWithDailyResults(
  gamesDocs: any[],
  resultsDocs: any[],
  yesterdayIST: string,
  todayIST: string,
  now: Date
) {
  const resultMap = new Map<string, any>()
  for (const r of resultsDocs) {
    resultMap.set(`${r.game_id}:${r.result_date}`, r)
  }

  const holdYesterdayInHero = isBeforeISTNoon(now)

  return gamesDocs.map((raw) => {
    const g = serializeGame(raw)
    const yRow = resultMap.get(`${g.id}:${yesterdayIST}`)
    const tRow = resultMap.get(`${g.id}:${todayIST}`)
    const yVisible = isResultPubliclyVisible(yRow, now)
    const tVisible = isResultPubliclyVisible(tRow, now)
    const yesterdayResult = yVisible ? normalizeTwoDigitNumber(yRow?.result_number) : null
    const todayResult = tVisible ? normalizeTwoDigitNumber(tRow?.result_number) : null
    const heroIsHoldover = !todayResult && holdYesterdayInHero && Boolean(yesterdayResult)
    const heroResult = todayResult ?? (heroIsHoldover ? yesterdayResult : null)

    return {
      id: g.id,
      name: g.name,
      slug: g.slug,
      result_time: g.result_time,
      time_display: formatTime12h(g.result_time),
      section_type: g.section_type,
      show_in_hero: g.show_in_hero,
      show_in_banner: g.show_in_banner,
      table_section: g.table_section,
      display_order: g.display_order,
      yesterday_result: yesterdayResult,
      today_result: todayResult,
      hero_result: heroResult,
      hero_is_holdover: heroIsHoldover,
      is_waiting: !tVisible,
    }
  })
}

export async function buildLivePortalPayload(now: Date = new Date()) {
  const db = await connectDb()
  const todayIST = getISTDateISO(0, now)
  const yesterdayIST = getISTDateISO(-1, now)

  const [gamesDocs, resultsDocs] = await Promise.all([
    db
      .collection(COLLECTIONS.GAMES)
      .find({ is_active: true })
      .sort({ display_order: 1, result_time: 1 })
      .toArray(),
    db
      .collection(COLLECTIONS.DAILY_RESULTS)
      .find(
        { result_date: { $in: [yesterdayIST, todayIST] } },
        { projection: { game_id: 1, result_date: 1, result_number: 1, status: 1, publish_at: 1 } }
      )
      .toArray(),
  ])

  const enrichedGames = enrichGamesWithDailyResults(
    gamesDocs,
    resultsDocs,
    yesterdayIST,
    todayIST,
    now
  )
  const payload = {
    success: true,
    data: {
      heroFeatured: enrichedGames.filter((g) => g.show_in_hero),
      specialBanner: enrichedGames.filter((g) => g.show_in_banner),
      table1: enrichedGames.filter((g) => g.table_section === 'main_table_1'),
      table2: enrichedGames.filter((g) => g.table_section === 'main_table_2'),
      allGames: enrichedGames,
      istMeta: {
        today: todayIST,
        yesterday: yesterdayIST,
        serverTimeISO: now.toISOString(),
        version: getCacheVersion(),
        configVersion: getConfigVersion(),
      },
    },
  }

  return { payload, ttlMs: computeSmartCacheTtlMs(resultsDocs, 20_000, now) }
}

export async function buildFullPortalPayload(now: Date = new Date()) {
  const db = await connectDb()
  const todayIST = getISTDateISO(0, now)
  const yesterdayIST = getISTDateISO(-1, now)
  const currentYear = parseInt(todayIST.slice(0, 4), 10)

  const [configDoc, gamesDocs, resultsDocs, khaiwalDocs, infoDocs, faqDocs, blogDocs, yearDocs] =
    await Promise.all([
      db.collection(COLLECTIONS.SITE_CONFIG).findOne({ _id: 'main' as any }),
      db
        .collection(COLLECTIONS.GAMES)
        .find({ is_active: true })
        .sort({ display_order: 1, result_time: 1 })
        .toArray(),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .find(
          { result_date: { $in: [yesterdayIST, todayIST] } },
          { projection: { game_id: 1, result_date: 1, result_number: 1, status: 1, publish_at: 1 } }
        )
        .toArray(),
      db
        .collection(COLLECTIONS.KHAIWAL_CARDS)
        .find({ is_active: true })
        .sort({ display_order: 1 })
        .toArray(),
      db
        .collection(COLLECTIONS.INFO_BLOCKS)
        .find({ is_active: true })
        .sort({ display_order: 1 })
        .toArray(),
      db
        .collection(COLLECTIONS.FAQS)
        .find({ $or: [{ is_active: true }, { isActive: true }] })
        .sort({ display_order: 1, displayOrder: 1 })
        .toArray(),
      db
        .collection(COLLECTIONS.BLOGS)
        .find({ $or: [{ is_published: true }, { isPublished: true }] })
        .sort({ published_at: -1, publishedAt: -1 })
        .limit(6)
        .toArray(),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .aggregate([
          { $match: { status: 'published', publish_at: { $lte: now.toISOString() } } },
          { $project: { year: { $substr: ['$result_date', 0, 4] } } },
          { $group: { _id: '$year' } },
        ])
        .toArray(),
    ])

  const enrichedGames = enrichGamesWithDailyResults(
    gamesDocs,
    resultsDocs,
    yesterdayIST,
    todayIST,
    now
  )
  const yearSet = new Set<number>([configDoc?.default_chart_year || currentYear])
  for (const y of yearDocs) {
    const yr = parseInt(String(y._id || ''), 10)
    if (!Number.isNaN(yr)) yearSet.add(yr)
  }

  const payload = {
    success: true,
    data: {
      siteConfig: configDoc ? serializeDoc(configDoc) : null,
      heroFeatured: enrichedGames.filter((g) => g.show_in_hero),
      specialBanner: enrichedGames.filter((g) => g.show_in_banner),
      table1: enrichedGames.filter((g) => g.table_section === 'main_table_1'),
      table2: enrichedGames.filter((g) => g.table_section === 'main_table_2'),
      allGames: enrichedGames,
      khaiwalCards: khaiwalDocs.map(serializeDoc),
      infoBlocks: infoDocs.map(serializeDoc),
      faqs: faqDocs.map(serializeDoc),
      blogs: blogDocs.map(serializeDoc),
      availableYears: Array.from(yearSet).sort((a, b) => b - a),
      istMeta: {
        today: todayIST,
        yesterday: yesterdayIST,
        serverTimeISO: now.toISOString(),
        version: getCacheVersion(),
        configVersion: getConfigVersion(),
      },
    },
  }

  return { payload, ttlMs: computeSmartCacheTtlMs(resultsDocs, 30_000, now) }
}

export async function buildMonthlyChartPayload(
  month: number,
  year: number,
  gameSlugFilter = '',
  now: Date = new Date()
) {
  if (
    Number.isNaN(month) ||
    Number.isNaN(year) ||
    month < 1 ||
    month > 12 ||
    year < 2000 ||
    year > 2100
  ) {
    throw new ApiError(400, 'Invalid month or year')
  }

  const todayIST = getISTDateISO(0, now)
  const mm = String(month).padStart(2, '0')
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const startDate = `${year}-${mm}-01`
  const endDate = `${year}-${mm}-${String(daysInMonth).padStart(2, '0')}`

  const currentYear = parseInt(todayIST.slice(0, 4), 10)
  const currentMonth = parseInt(todayIST.slice(5, 7), 10)
  const currentDay = parseInt(todayIST.slice(8, 10), 10)
  const isFutureMonth = year > currentYear || (year === currentYear && month > currentMonth)
  const isCurrentMonth = year === currentYear && month === currentMonth
  const maxDayToShow = isCurrentMonth ? currentDay : isFutureMonth ? 0 : daysInMonth

  const db = await connectDb()
  const gameQuery: Record<string, any> = { is_active: true }
  if (gameSlugFilter) gameQuery.slug = toSlug(gameSlugFilter)

  const [gamesDocs, resultsDocs] = await Promise.all([
    db
      .collection(COLLECTIONS.GAMES)
      .find(gameQuery)
      .sort({ display_order: 1, result_time: 1 })
      .toArray(),
    maxDayToShow > 0
      ? db
          .collection(COLLECTIONS.DAILY_RESULTS)
          .find(
            { result_date: { $gte: startDate, $lte: endDate }, status: 'published' },
            {
              projection: {
                game_id: 1,
                result_date: 1,
                result_number: 1,
                status: 1,
                publish_at: 1,
              },
            }
          )
          .toArray()
      : Promise.resolve([]),
  ])

  const games = gamesDocs.map(serializeGame)
  const cellMap = new Map<string, string>()
  for (const r of resultsDocs) {
    if (!isResultPubliclyVisible(r, now)) continue
    const normalized = normalizeTwoDigitNumber(r.result_number)
    if (normalized) cellMap.set(`${r.game_id}:${r.result_date}`, normalized)
  }

  const table1Games = games.filter(
    (g) =>
      g.table_section === 'main_table_1' || (g.show_in_banner && g.table_section !== 'main_table_2')
  )
  const table1Ids = new Set(table1Games.map((g) => g.id))
  const table2Games = games.filter((g) => !table1Ids.has(g.id))

  const rows = []
  for (let day = 1; day <= maxDayToShow; day++) {
    const dd = String(day).padStart(2, '0')
    const isoDate = `${year}-${mm}-${dd}`
    const values: Record<string, string> = {}
    for (const g of games) {
      values[g.id] = cellMap.get(`${g.id}:${isoDate}`) || '-'
    }
    rows.push({ day: dd, dateLabel: `${dd}-${mm}`, isoDate, values })
  }

  const payload = {
    success: true,
    data: {
      month,
      year,
      daysInMonth,
      table1Games: table1Games.map((g) => ({ id: g.id, name: g.name, slug: g.slug })),
      table2Games: table2Games.map((g) => ({ id: g.id, name: g.name, slug: g.slug })),
      rows,
    },
  }

  const ttlMs = isCurrentMonth ? computeSmartCacheTtlMs(resultsDocs, 20_000, now) : 120_000
  return { payload, ttlMs }
}
