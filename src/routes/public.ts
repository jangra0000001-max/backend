import { Router, Request, Response } from 'express'
import { ObjectId } from 'mongodb'
import { COLLECTIONS, connectDb, serializeDoc, serializeGame } from '../db'
import {
  computeISTPublishAtISO,
  computeSmartCacheTtlMs,
  formatTime12h,
  getISTDateISO,
  isResultPubliclyVisible,
  normalizeTwoDigitNumber,
} from '../utils/ist'
import {
  getCached,
  getCacheVersion,
  getConfigVersion,
  invalidatePublicCache,
  sendCachedJson,
  setCached,
} from '../utils/cache'
import { sanitizeRichText, sanitizeText, toSlug } from '../utils/validation'
import {
  AuthedRequest,
  createRateLimiter,
  extractTokenUser,
  logAudit,
  requireAdmin,
} from '../middleware/auth'

const router = Router()
const publicReadLimiter = createRateLimiter('public_read', 180, 60_000)

function toObjectId(id: string): ObjectId | null {
  try {
    return new ObjectId(id)
  } catch {
    return null
  }
}

const DEFAULT_SETTINGS = {
  siteName: 'A7-SATTAKING',
  siteTagline: 'A7SATTA OFFICIAL',
  siteLogoText: 'A7SATTA',
  siteDescription:
    'Official Informational Result Archive & Historical Records Portal — Daily Timetables, Monthly & Yearly Record Charts.',
  logoUrl: '',
  faviconUrl: '/favicon.ico',
  contactEmail: 'support@a7-satta.com',
  contactPhone: '+91-9876543210',
  contactAddress: 'New Delhi, India',
  navigationLinks: [
    { label: 'A7SATTA', href: '/' },
    { label: 'CHART', href: '/yearchart' },
    { label: 'CONTACT', href: '/contact' },
    { label: 'LOGIN', href: '/login' },
  ],
  footerContent:
    'A7 Satta is an informational archival portal providing verified daily result updates and historical record charts for reference purposes only.',
  websiteIntroduction:
    'Welcome to our official informational portal. Explore real-time daily published records, historical monthly tables, and comprehensive yearly archive charts.',
  disclaimer:
    'DISCLAIMER: This website is a strictly non-commercial, read-only informational portal displaying historical and published record archives for reference purposes only.',
  seoTitle: 'A7 Satta King - Live Results, Monthly Charts & Historical Records',
  seoDescription:
    'Explore daily published results, scheduled publication times, and complete monthly & yearly historical record charts in one read-only informational portal.',
  seoKeywords:
    'satta king, satta result, gali result, disawar result, faridabad result, ghaziabad result, monthly record chart, yearly chart',
  timezone: 'Asia/Kolkata',
  maintenanceMode: false,
}

const DEFAULT_PAGES = [
  {
    slug: 'about-us',
    title: 'About Us',
    content:
      '<p>We operate a dedicated, read-only informational archive presenting daily published record updates, scheduled publication timetables in IST (Asia/Kolkata), and multi-year historical data charts.</p>',
    is_published: true,
  },
  {
    slug: 'contact-us',
    title: 'Contact Us',
    content:
      '<p>If you notice a discrepancy in an archived record or have questions regarding website information, please reach out to our editorial support team via the contact channels listed on this page.</p>',
    is_published: true,
  },
  {
    slug: 'privacy-policy',
    title: 'Privacy Policy',
    content:
      '<p>We respect visitor privacy. Public browsing of our informational result tables and historical record charts does not require account registration.</p>',
    is_published: true,
  },
  {
    slug: 'terms-and-conditions',
    title: 'Terms & Conditions',
    content:
      '<p>All published figures, schedules, and historical charts are provided strictly for informational and archival reference purposes only.</p>',
    is_published: true,
  },
  {
    slug: 'disclaimer',
    title: 'Legal Disclaimer',
    content:
      '<p>This website is a non-commercial, read-only informational portal. All data is provided for historical reference only without warranty of any kind.</p>',
    is_published: true,
  },
]

function enrichGamesWithDailyResults(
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

  return gamesDocs.map((raw) => {
    const g = serializeGame(raw)
    const yRow = resultMap.get(`${g.id}:${yesterdayIST}`)
    const tRow = resultMap.get(`${g.id}:${todayIST}`)
    const yVisible = isResultPubliclyVisible(yRow, now)
    const tVisible = isResultPubliclyVisible(tRow, now)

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
      yesterday_result: yVisible ? normalizeTwoDigitNumber(yRow?.result_number) : null,
      today_result: tVisible ? normalizeTwoDigitNumber(tRow?.result_number) : null,
      is_waiting: !tVisible,
    }
  })
}

// GET /api/portal/live — Lightweight delta endpoint (~1-2KB) for 30s polling & Refresh button
router.get('/portal/live', publicReadLimiter, async (req: Request, res: Response) => {
  try {
    const now = new Date()
    const todayIST = getISTDateISO(0, now)
    const cacheKey = `portal:live:${todayIST}`
    const cached = getCached(cacheKey, now.getTime())
    if (cached) {
      sendCachedJson(req, res, cached, 3, 15)
      return
    }

    const db = await connectDb()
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

    const enrichedGames = enrichGamesWithDailyResults(gamesDocs, resultsDocs, yesterdayIST, todayIST, now)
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

    const ttlMs = computeSmartCacheTtlMs(resultsDocs, 20_000, now)
    const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
    sendCachedJson(req, res, entry, 3, 15)
  } catch (error: any) {
    console.error('Error loading live portal delta:', error)
    res.status(500).json({ success: false, error: 'Failed to load live results' })
  }
})

// GET /api/portal
router.get('/portal', publicReadLimiter, async (req: Request, res: Response) => {
  try {
    const now = new Date()
    const todayIST = getISTDateISO(0, now)
    const cacheKey = `portal:full:${todayIST}`
    const cached = getCached(cacheKey, now.getTime())
    if (cached) {
      sendCachedJson(req, res, cached, 5, 25)
      return
    }

    const db = await connectDb()
    const yesterdayIST = getISTDateISO(-1, now)
    const currentYear = parseInt(todayIST.slice(0, 4), 10)

    const [
      configDoc,
      gamesDocs,
      resultsDocs,
      khaiwalDocs,
      infoDocs,
      faqDocs,
      blogDocs,
      yearDocs,
    ] = await Promise.all([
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

    const enrichedGames = enrichGamesWithDailyResults(gamesDocs, resultsDocs, yesterdayIST, todayIST, now)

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

    const ttlMs = computeSmartCacheTtlMs(resultsDocs, 30_000, now)
    const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
    sendCachedJson(req, res, entry, 5, 25)
  } catch (error: any) {
    console.error('Error loading portal data:', error)
    res.status(500).json({ success: false, error: 'Failed to load portal data' })
  }
})

// GET /api/latest-settings
router.get('/latest-settings', async (_req: Request, res: Response) => {
  try {
    const db = await connectDb()
    const row = await db.collection(COLLECTIONS.SITE_CONFIG).findOne({ _id: 'main' as any })
    res.json({
      success: true,
      data: {
        ...DEFAULT_SETTINGS,
        siteName: row?.site_logo_text || DEFAULT_SETTINGS.siteName,
        siteTagline: row?.site_title || DEFAULT_SETTINGS.siteTagline,
        siteLogoText: row?.site_logo_text || DEFAULT_SETTINGS.siteLogoText,
        siteDescription: row?.seo_description || DEFAULT_SETTINGS.siteDescription,
        marqueeText: row?.marquee_text || DEFAULT_SETTINGS.siteDescription,
        footerContent: row?.footer_copyright || DEFAULT_SETTINGS.footerContent,
        websiteIntroduction:
          row?.hero_top_hindi_tagline || DEFAULT_SETTINGS.websiteIntroduction,
        disclaimer: row?.footer_disclaimer || DEFAULT_SETTINGS.disclaimer,
        seoTitle: row?.seo_title || DEFAULT_SETTINGS.seoTitle,
        seoDescription: row?.seo_description || DEFAULT_SETTINGS.seoDescription,
        seoKeywords: row?.seo_keywords || DEFAULT_SETTINGS.seoKeywords,
        siteConfig: row ? serializeDoc(row) : {},
      },
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load settings' })
  }
})

// GET /api/charts/monthly
router.get('/charts/monthly', publicReadLimiter, async (req: Request, res: Response) => {
  try {
    const now = new Date()
    const todayIST = getISTDateISO(0, now)
    const defaultYear = parseInt(todayIST.slice(0, 4), 10)
    const defaultMonth = parseInt(todayIST.slice(5, 7), 10)
    const month = parseInt(String(req.query.month || defaultMonth), 10)
    const year = parseInt(String(req.query.year || defaultYear), 10)
    const gameSlugFilter = req.query.game ? toSlug(String(req.query.game)) : ''

    if (
      Number.isNaN(month) ||
      Number.isNaN(year) ||
      month < 1 ||
      month > 12 ||
      year < 2000 ||
      year > 2100
    ) {
      res.status(400).json({ success: false, error: 'Invalid month or year' })
      return
    }

    const cacheKey = `charts:monthly:${year}:${month}:${gameSlugFilter || 'all'}:${todayIST}`
    const cached = getCached(cacheKey, now.getTime())
    if (cached) {
      sendCachedJson(req, res, cached, 10, 50)
      return
    }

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
    if (gameSlugFilter) gameQuery.slug = gameSlugFilter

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
              {
                result_date: { $gte: startDate, $lte: endDate },
                status: 'published',
              },
              { projection: { game_id: 1, result_date: 1, result_number: 1, status: 1, publish_at: 1 } }
            )
            .toArray()
        : Promise.resolve([]),
    ])

    const games = gamesDocs.map(serializeGame)
    const cellMap = new Map<string, string>()
    for (const r of resultsDocs) {
      if (!isResultPubliclyVisible(r, now)) continue
      const normalized = normalizeTwoDigitNumber(r.result_number)
      if (normalized) {
        cellMap.set(`${r.game_id}:${r.result_date}`, normalized)
      }
    }

    // Deduplicated partition: every active game appears in exactly one table (no duplicates, no silent drops)
    const table1Games = games.filter(
      (g) => g.table_section === 'main_table_1' || (g.show_in_banner && g.table_section !== 'main_table_2')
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
      rows.push({
        day: dd,
        dateLabel: `${dd}-${mm}`,
        isoDate,
        values,
      })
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

    const ttlMs = isCurrentMonth
      ? computeSmartCacheTtlMs(resultsDocs, 20_000, now)
      : 120_000
    const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
    sendCachedJson(req, res, entry, 10, 50)
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Failed to fetch monthly chart' })
  }
})

// GET /api/yearcharts
router.get('/yearcharts', publicReadLimiter, async (req: Request, res: Response) => {
  try {
    const now = new Date()
    const todayIST = getISTDateISO(0, now)
    const cacheKey = `yearcharts:index:${todayIST}`
    const cached = getCached(cacheKey, now.getTime())
    if (cached) {
      sendCachedJson(req, res, cached, 15, 60)
      return
    }

    const db = await connectDb()
    const currentYear = Number(todayIST.slice(0, 4))

    const [gamesDocs, groupedYears] = await Promise.all([
      db
        .collection(COLLECTIONS.GAMES)
        .find({ is_active: true })
        .sort({ display_order: 1 })
        .toArray(),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .aggregate([
          { $match: { status: 'published', publish_at: { $lte: now.toISOString() } } },
          {
            $group: {
              _id: {
                game_id: '$game_id',
                year: { $substr: ['$result_date', 0, 4] },
              },
            },
          },
        ])
        .toArray(),
    ])

    const games = gamesDocs.map(serializeDoc)
    const yearSetByGame = new Map<string, Set<string>>()
    const globalYears = new Set<string>([String(currentYear)])

    for (const row of groupedYears) {
      const y = String(row._id?.year || '')
      const gId = String(row._id?.game_id || '')
      if (!/^\d{4}$/.test(y) || !gId) continue
      globalYears.add(y)
      if (!yearSetByGame.has(gId)) {
        yearSetByGame.set(gId, new Set([String(currentYear)]))
      }
      yearSetByGame.get(gId)!.add(y)
    }

    const allYears = Array.from(globalYears).sort((a, b) => Number(b) - Number(a))
    const gamesWithYears: Record<string, string[]> = {}
    const chartMatrix = games.map((g) => {
      const yrs = Array.from(yearSetByGame.get(g.id) || [String(currentYear)]).sort(
        (a, b) => Number(b) - Number(a)
      )
      gamesWithYears[g.slug] = yrs
      return { game: g.name, slug: g.slug, years: yrs }
    })

    const payload = {
      success: true,
      data: {
        gamesWithYears,
        chartMatrix,
        allGames: games.map((g) => g.slug),
        allYears,
        stats: {
          totalCharts: chartMatrix.length * allYears.length,
          totalGames: games.length,
          totalYears: allYears.length,
        },
      },
    }

    const entry = setCached(cacheKey, payload, 60_000, now.getTime())
    sendCachedJson(req, res, entry, 15, 60)
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Failed to fetch year charts' })
  }
})

// GET /api/yearchart/:game/:year
router.get('/yearchart/:game/:year', publicReadLimiter, async (req: Request, res: Response) => {
  try {
    const cleanSlug = toSlug(String(req.params.game || ''))
    const yearNum = Number(req.params.year)
    if (!cleanSlug || !Number.isInteger(yearNum) || yearNum < 2000 || yearNum > 2100) {
      res.status(400).json({ success: false, error: 'Valid game and 4-digit year are required' })
      return
    }

    const now = new Date()
    const todayIST = getISTDateISO(0, now)
    const cacheKey = `yearchart:${cleanSlug}:${yearNum}:${todayIST}`
    const cached = getCached(cacheKey, now.getTime())
    if (cached) {
      sendCachedJson(req, res, cached, 15, 60)
      return
    }

    const db = await connectDb()
    const gameDoc = await db.collection(COLLECTIONS.GAMES).findOne({ slug: cleanSlug })
    const chartGrid: string[][] = Array.from({ length: 31 }, (_, i) => [
      String(i + 1).padStart(2, '0'),
      ...Array(12).fill('-'),
    ])

    if (!gameDoc) {
      const emptyPayload = {
        success: true,
        data: { game: cleanSlug, year: String(yearNum), chartData: chartGrid },
      }
      const entry = setCached(cacheKey, emptyPayload, 30_000, now.getTime())
      sendCachedJson(req, res, entry, 15, 60)
      return
    }

    const gameId = String(gameDoc._id)
    const resultRows = await db
      .collection(COLLECTIONS.DAILY_RESULTS)
      .find(
        {
          game_id: gameId,
          result_date: { $gte: `${yearNum}-01-01`, $lte: `${yearNum}-12-31` },
          status: 'published',
        },
        { projection: { result_date: 1, result_number: 1, status: 1, publish_at: 1 } }
      )
      .toArray()

    for (const row of resultRows) {
      if (!isResultPubliclyVisible(row, now)) continue
      const val = normalizeTwoDigitNumber(row.result_number)
      if (!val) continue
      const parts = String(row.result_date).split('-')
      const monthIdx = Number(parts[1])
      const dayNum = Number(parts[2])
      if (monthIdx < 1 || monthIdx > 12) continue
      const maxDayInMonth = new Date(Date.UTC(yearNum, monthIdx, 0)).getUTCDate()
      if (dayNum >= 1 && dayNum <= maxDayInMonth) {
        chartGrid[dayNum - 1][monthIdx] = val
      }
    }

    const payload = {
      success: true,
      data: { game: gameDoc.slug, year: String(yearNum), chartData: chartGrid },
    }
    const isCurrentYear = yearNum === Number(todayIST.slice(0, 4))
    const ttlMs = isCurrentYear ? computeSmartCacheTtlMs(resultRows, 30_000, now) : 120_000
    const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
    sendCachedJson(req, res, entry, 15, 60)
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Failed to fetch year chart' })
  }
})

// GET /api/game-history/:slug
router.get('/game-history/:slug', publicReadLimiter, async (req: Request, res: Response) => {
  try {
    const cleanSlug = toSlug(String(req.params.slug || ''))
    const now = new Date()
    const todayIST = getISTDateISO(0, now)
    const yesterdayIST = getISTDateISO(-1, now)
    const currentYear = Number(todayIST.slice(0, 4))
    const year = parseInt(String(req.query.year || currentYear), 10) || currentYear
    if (year < 2000 || year > 2100) {
      res.status(400).json({ success: false, error: 'Valid 4-digit year is required' })
      return
    }

    const cacheKey = `game-history:${cleanSlug}:${year}:${todayIST}`
    const cached = getCached(cacheKey, now.getTime())
    if (cached) {
      sendCachedJson(req, res, cached, 10, 45)
      return
    }

    const db = await connectDb()
    const gameDoc = await db.collection(COLLECTIONS.GAMES).findOne({ slug: cleanSlug })
    if (!gameDoc) {
      res.status(404).json({ success: false, error: 'Record game not found' })
      return
    }

    const game = serializeDoc(gameDoc)
    const [todayRow, yestRow, yearRows, groupedYears] = await Promise.all([
      db.collection(COLLECTIONS.DAILY_RESULTS).findOne({ game_id: game.id, result_date: todayIST }),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .findOne({ game_id: game.id, result_date: yesterdayIST }),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .find(
          {
            game_id: game.id,
            result_date: { $gte: `${year}-01-01`, $lte: `${year}-12-31` },
            status: 'published',
          },
          { projection: { result_date: 1, result_number: 1, status: 1, publish_at: 1 } }
        )
        .toArray(),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .aggregate([
          {
            $match: {
              game_id: game.id,
              status: 'published',
              publish_at: { $lte: now.toISOString() },
            },
          },
          { $project: { year: { $substr: ['$result_date', 0, 4] } } },
          { $group: { _id: '$year' } },
        ])
        .toArray(),
    ])

    const chartGrid: string[][] = Array.from({ length: 31 }, (_, i) => [
      String(i + 1).padStart(2, '0'),
      ...Array(12).fill('-'),
    ])

    for (const row of yearRows) {
      if (!isResultPubliclyVisible(row, now)) continue
      const val = normalizeTwoDigitNumber(row.result_number)
      if (!val) continue
      const parts = String(row.result_date).split('-')
      const monthIdx = Number(parts[1])
      const dayNum = Number(parts[2])
      if (monthIdx < 1 || monthIdx > 12) continue
      const maxDayInMonth = new Date(Date.UTC(year, monthIdx, 0)).getUTCDate()
      if (dayNum >= 1 && dayNum <= maxDayInMonth) {
        chartGrid[dayNum - 1][monthIdx] = val
      }
    }

    const yearsSet = new Set<number>([currentYear])
    for (const r of groupedYears) {
      const y = parseInt(String(r._id || ''), 10)
      if (!Number.isNaN(y) && y >= 2000) yearsSet.add(y)
    }

    const payload = {
      success: true,
      data: {
        game: {
          id: game.id,
          name: game.name,
          slug: game.slug,
          category: game.section_type,
          scheduledTime: formatTime12h(game.result_time),
        },
        latest: {
          date: todayIST,
          todayResult: isResultPubliclyVisible(todayRow, now)
            ? normalizeTwoDigitNumber(todayRow?.result_number)
            : null,
          yesterdayResult: isResultPubliclyVisible(yestRow, now)
            ? normalizeTwoDigitNumber(yestRow?.result_number)
            : null,
        },
        year,
        availableYears: Array.from(yearsSet).sort((a, b) => b - a),
        chartData: chartGrid,
      },
    }

    const ttlMs = computeSmartCacheTtlMs(
      [...(todayRow ? [todayRow] : []), ...yearRows],
      30_000,
      now
    )
    const entry = setCached(cacheKey, payload, ttlMs, now.getTime())
    sendCachedJson(req, res, entry, 10, 45)
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Failed to fetch history' })
  }
})

// GET /api/charts/yearly
router.get('/charts/yearly', async (req: Request, res: Response) => {
  const slug = toSlug(String(req.query.slug || ''))
  if (!slug) {
    res.status(400).json({ success: false, error: 'Game slug is required' })
    return
  }
  req.params.slug = slug
  const nextUrl = `/api/game-history/${encodeURIComponent(slug)}?year=${encodeURIComponent(String(req.query.year || ''))}`
  res.redirect(307, nextUrl)
})

// BLOGS CRUD
router.get('/blogs', async (req: Request, res: Response) => {
  try {
    const showAll = req.query.all === 'true' && extractTokenUser(req)?.role === 'admin'
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1)
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '12'), 10) || 12))
    const skip = (page - 1) * limit

    const db = await connectDb()
    const filter = showAll ? {} : { $or: [{ is_published: true }, { isPublished: true }] }
    const [docs, total] = await Promise.all([
      db
        .collection(COLLECTIONS.BLOGS)
        .find(filter)
        .sort({ published_at: -1, publishedAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection(COLLECTIONS.BLOGS).countDocuments(filter),
    ])

    res.json({
      success: true,
      data: docs.map(serializeDoc),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to fetch blogs' })
  }
})

router.get('/blogs/:slug', async (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || '').toLowerCase()
    const isAdmin = extractTokenUser(req)?.role === 'admin'
    const db = await connectDb()
    const doc = await db.collection(COLLECTIONS.BLOGS).findOne(
      isAdmin
        ? { slug }
        : { slug, $or: [{ is_published: true }, { isPublished: true }] }
    )
    if (!doc) {
      res.status(404).json({ success: false, error: 'Blog post not found' })
      return
    }
    res.json({ success: true, data: serializeDoc(doc) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to fetch blog' })
  }
})

router.post('/blogs', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const title = sanitizeText(req.body?.title || '')
    const slug = toSlug(sanitizeText(req.body?.slug || title))
    const content = sanitizeRichText(req.body?.content || '')
    if (title.length < 5 || !slug || content.length < 20) {
      res
        .status(400)
        .json({ success: false, error: 'Title (min 5), valid slug, and content (min 20) are required' })
      return
    }

    const tags = Array.isArray(req.body.tags)
      ? req.body.tags.map((t: any) => sanitizeText(t)).filter(Boolean)
      : String(req.body.tags || '')
          .split(',')
          .map((t) => sanitizeText(t))
          .filter(Boolean)

    const db = await connectDb()
    const now = new Date()
    const doc = {
      title,
      slug,
      excerpt: sanitizeText(req.body.excerpt || ''),
      content,
      cover_image: sanitizeText(req.body.coverImage || req.body.cover_image || '/blog-charts.svg'),
      tags,
      author: sanitizeText(req.body.author || 'Editorial Team'),
      is_published: req.body.isPublished !== undefined ? Boolean(req.body.isPublished) : req.body.is_published !== false,
      published_at: now.toISOString(),
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    }
    const inserted = await db.collection(COLLECTIONS.BLOGS).insertOne(doc)
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'CREATE',
      entity: 'blogs',
      entityId: String(inserted.insertedId),
      summary: `Created blog "${title}"`,
      req,
    })
    res.status(201).json({ success: true, data: { ...doc, id: String(inserted.insertedId) } })
  } catch (error: any) {
    if (error?.code === 11000) {
      res.status(409).json({ success: false, error: 'A blog with that slug already exists' })
      return
    }
    res.status(500).json({ success: false, error: error?.message || 'Failed to create blog' })
  }
})

router.put('/blogs/:slug', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const param = String(req.params.slug || '')
    const title = sanitizeText(req.body?.title || '')
    const content = sanitizeRichText(req.body?.content || '')
    if (title.length < 5 || content.length < 20) {
      res.status(400).json({ success: false, error: 'Title (min 5) and content (min 20) are required' })
      return
    }
    const db = await connectDb()
    const oid = toObjectId(param)
    const filter = oid ? { $or: [{ _id: oid }, { slug: param.toLowerCase() }] } : { slug: param.toLowerCase() }
    const update = {
      $set: {
        title,
        excerpt: sanitizeText(req.body.excerpt || ''),
        content,
        cover_image: sanitizeText(req.body.coverImage || req.body.cover_image || '/blog-charts.svg'),
        tags: Array.isArray(req.body.tags) ? req.body.tags.map((t: any) => sanitizeText(t)).filter(Boolean) : [],
        author: sanitizeText(req.body.author || 'Editorial Team'),
        is_published: req.body.is_published !== undefined ? Boolean(req.body.is_published) : true,
        updated_at: new Date().toISOString(),
      },
    }
    const result = await db.collection(COLLECTIONS.BLOGS).findOneAndUpdate(filter, update, { returnDocument: 'after' })
    if (!result) {
      res.status(404).json({ success: false, error: 'Blog post not found' })
      return
    }
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'blogs',
      entityId: param,
      summary: `Updated blog "${title}"`,
      req,
    })
    res.json({ success: true, data: serializeDoc(result) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to update blog' })
  }
})

router.delete('/blogs/:slug', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const param = String(req.params.slug || '')
    const db = await connectDb()
    const oid = toObjectId(param)
    const filter = oid ? { $or: [{ _id: oid }, { slug: param.toLowerCase() }] } : { slug: param.toLowerCase() }
    await db.collection(COLLECTIONS.BLOGS).deleteOne(filter)
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'DELETE',
      entity: 'blogs',
      entityId: param,
      summary: `Deleted blog ${param}`,
      req,
    })
    res.json({ success: true, message: 'Blog deleted' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to delete blog' })
  }
})

// FAQS CRUD
router.get('/faqs', async (req: Request, res: Response) => {
  try {
    const showAll = req.query.all === 'true' && extractTokenUser(req)?.role === 'admin'
    const db = await connectDb()
    const docs = await db
      .collection(COLLECTIONS.FAQS)
      .find(showAll ? {} : { $or: [{ is_active: true }, { isActive: true }] })
      .sort({ display_order: 1, displayOrder: 1 })
      .toArray()
    res.json({ success: true, data: docs.map(serializeDoc) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to fetch FAQs' })
  }
})

router.post('/faqs', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const question = sanitizeText(req.body?.question || '')
    const answer = sanitizeText(req.body?.answer || '')
    if (question.length < 5 || answer.length < 10) {
      res.status(400).json({ success: false, error: 'Question (min 5) and answer (min 10) are required' })
      return
    }
    const db = await connectDb()
    const doc = {
      question,
      answer,
      display_order: Number(req.body.displayOrder ?? req.body.display_order) || 0,
      is_active: req.body.isActive !== undefined ? Boolean(req.body.isActive) : req.body.is_active !== false,
      created_at: new Date().toISOString(),
    }
    const inserted = await db.collection(COLLECTIONS.FAQS).insertOne(doc)
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'CREATE',
      entity: 'faqs',
      entityId: String(inserted.insertedId),
      summary: `Created FAQ "${question.slice(0, 50)}"`,
      req,
    })
    res.status(201).json({ success: true, data: { ...doc, id: String(inserted.insertedId) } })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to create FAQ' })
  }
})

router.put('/faqs/:id', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.params.id || ''))
    const question = sanitizeText(req.body?.question || '')
    const answer = sanitizeText(req.body?.answer || '')
    if (!oid || question.length < 5 || answer.length < 10) {
      res.status(400).json({ success: false, error: 'Valid id, question, and answer are required' })
      return
    }
    const db = await connectDb()
    const updated = await db.collection(COLLECTIONS.FAQS).findOneAndUpdate(
      { _id: oid },
      {
        $set: {
          question,
          answer,
          display_order: Number(req.body.displayOrder ?? req.body.display_order) || 0,
          is_active: req.body.is_active !== undefined ? Boolean(req.body.is_active) : true,
          updated_at: new Date().toISOString(),
        },
      },
      { returnDocument: 'after' }
    )
    if (!updated) {
      res.status(404).json({ success: false, error: 'FAQ not found' })
      return
    }
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'faqs',
      entityId: String(req.params.id),
      summary: `Updated FAQ "${question.slice(0, 50)}"`,
      req,
    })
    res.json({ success: true, data: serializeDoc(updated) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to update FAQ' })
  }
})

router.delete('/faqs/:id', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.params.id || ''))
    if (!oid) {
      res.status(400).json({ success: false, error: 'Valid FAQ id required' })
      return
    }
    const db = await connectDb()
    await db.collection(COLLECTIONS.FAQS).deleteOne({ _id: oid })
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'DELETE',
      entity: 'faqs',
      entityId: String(req.params.id),
      summary: `Deleted FAQ ${req.params.id}`,
      req,
    })
    res.json({ success: true, message: 'FAQ deleted' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to delete FAQ' })
  }
})

// PAGES CRUD
router.get('/pages', async (_req: Request, res: Response) => {
  try {
    const db = await connectDb()
    const docs = await db.collection(COLLECTIONS.PAGES).find({}).toArray()
    res.json({ success: true, data: docs.length > 0 ? docs.map(serializeDoc) : DEFAULT_PAGES })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to fetch pages' })
  }
})

router.get('/pages/:slug', async (req: Request, res: Response) => {
  try {
    const slug = toSlug(String(req.params.slug || ''))
    const db = await connectDb()
    const doc = await db.collection(COLLECTIONS.PAGES).findOne({ slug })
    if (doc) {
      res.json({ success: true, data: serializeDoc(doc) })
      return
    }
    const fallback = DEFAULT_PAGES.find((p) => p.slug === slug)
    if (!fallback) {
      res.status(404).json({ success: false, error: 'Page not found' })
      return
    }
    res.json({ success: true, data: fallback })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to fetch page' })
  }
})

router.put('/pages/:slug', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const slug = toSlug(String(req.params.slug || ''))
    const title = sanitizeText(req.body?.title || '')
    const content = sanitizeRichText(req.body?.content || '')
    if (!slug || title.length < 2 || content.length < 10) {
      res.status(400).json({ success: false, error: 'Valid slug, title, and content required' })
      return
    }
    const db = await connectDb()
    const now = new Date().toISOString()
    const doc = await db.collection(COLLECTIONS.PAGES).findOneAndUpdate(
      { slug },
      {
        $set: {
          slug,
          title,
          content,
          seo_title: sanitizeText(req.body.seo_title || title),
          seo_description: sanitizeText(req.body.seo_description || ''),
          is_published: req.body.is_published !== undefined ? Boolean(req.body.is_published) : true,
          updated_at: now,
        },
        $setOnInsert: { created_at: now },
      },
      { upsert: true, returnDocument: 'after' }
    )
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'pages',
      entityId: slug,
      summary: `Updated CMS page "${slug}"`,
      req,
    })
    res.json({ success: true, data: doc ? serializeDoc(doc) : null })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to save page' })
  }
})

export default router
