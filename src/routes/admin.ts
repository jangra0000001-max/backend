import { Router, Request, Response } from 'express'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { ObjectId } from 'mongodb'
import { COLLECTIONS, connectDb, normalizeGamePlacement, serializeDoc, serializeGame } from '../db'
import {
  computeISTPublishAtISO,
  formatTime12h,
  getISTDateISO,
  isValidISODate,
  normalizeTime24h,
  normalizeTwoDigitNumber,
} from '../utils/ist'
import { isValidHttpUrl, sanitizeText, toSlug } from '../utils/validation'
import { invalidatePublicCache } from '../utils/cache'
import {
  AuthedRequest,
  checkRateLimit,
  createRateLimiter,
  getJwtSecret,
  logAudit,
  requireAdmin,
} from '../middleware/auth'

const router = Router()
const adminWriteLimiter = createRateLimiter('admin_write', 120, 60_000)

const VALID_SECTIONS = new Set([
  'hero_featured',
  'special_banner',
  'main_table_1',
  'main_table_2',
])

function toObjectId(id: string): ObjectId | null {
  try {
    return new ObjectId(id)
  } catch {
    return null
  }
}

// POST /api/auth/login
router.post('/auth/login', async (req: Request, res: Response) => {
  try {
    const rate = checkRateLimit(req, 'auth_login', 15, 60_000)
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfter))
      res.status(429).json({ success: false, error: 'Too many login attempts. Please wait.' })
      return
    }

    if (typeof req.body?.username !== 'string' || typeof req.body?.password !== 'string') {
      res.status(400).json({ success: false, error: 'Username and password must be strings' })
      return
    }

    const username = sanitizeText(req.body.username).toLowerCase()
    const password = req.body.password
    if (!username || !password) {
      res.status(400).json({ success: false, error: 'Username and password are required' })
      return
    }

    const db = await connectDb()
    const userDoc = await db.collection(COLLECTIONS.ADMIN_USERS).findOne({ username })
    if (!userDoc || !userDoc.is_active) {
      res.status(401).json({ success: false, error: 'Invalid credentials' })
      return
    }

    const isMatch = await bcrypt.compare(password, userDoc.password_hash)
    if (!isMatch) {
      res.status(401).json({ success: false, error: 'Invalid credentials' })
      return
    }

    await db
      .collection(COLLECTIONS.ADMIN_USERS)
      .updateOne({ _id: userDoc._id }, { $set: { last_login: new Date().toISOString() } })

    const userId = String(userDoc._id)
    const token = jwt.sign(
      { userId, username: userDoc.username, role: userDoc.role || 'admin' },
      getJwtSecret(),
      { expiresIn: '24h' }
    )

    await logAudit({
      username: userDoc.username,
      action: 'LOGIN',
      entity: 'auth',
      entityId: userId,
      summary: `Admin "${userDoc.username}" logged in`,
      req,
    })

    res.json({
      success: true,
      data: {
        token,
        user: { id: userId, username: userDoc.username, role: userDoc.role || 'admin' },
      },
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Authentication failed' })
  }
})

// Quick Results Live Console
router.get('/admin/quick-results', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const todayIST = getISTDateISO(0)
    const dateParam = String(req.query.date || todayIST)
    if (!isValidISODate(dateParam)) {
      res.status(400).json({ success: false, error: 'Invalid date format (YYYY-MM-DD)' })
      return
    }

    const [y, m, d] = dateParam.split('-').map(Number)
    const yesterdayDate = new Date(Date.UTC(y, m - 1, d) - 86_400_000).toISOString().slice(0, 10)

    const db = await connectDb()
    const [gamesDocs, resultsDocs] = await Promise.all([
      db
        .collection(COLLECTIONS.GAMES)
        .find({})
        .sort({ result_time: 1, display_order: 1 })
        .toArray(),
      db
        .collection(COLLECTIONS.DAILY_RESULTS)
        .find({ result_date: { $in: [yesterdayDate, dateParam] } })
        .toArray(),
    ])

    const map = new Map<string, any>()
    for (const r of resultsDocs) {
      map.set(`${r.game_id}:${r.result_date}`, r)
    }

    const games = gamesDocs.map((raw) => {
      const g = serializeGame(raw)
      const yRow = map.get(`${g.id}:${yesterdayDate}`)
      const tRow = map.get(`${g.id}:${dateParam}`)
      return {
        game_id: g.id,
        name: g.name,
        slug: g.slug,
        result_time: g.result_time,
        time_display: formatTime12h(g.result_time),
        section_type: g.section_type,
        show_in_hero: g.show_in_hero,
        show_in_banner: g.show_in_banner,
        table_section: g.table_section,
        is_active: g.is_active,
        yesterday_number: yRow?.result_number || null,
        today_id: tRow ? String(tRow._id) : null,
        today_number: tRow?.result_number || '',
        status: tRow?.status || 'pending',
        publish_at: tRow?.publish_at || computeISTPublishAtISO(dateParam, g.result_time),
        version: typeof tRow?.version === 'number' ? tRow.version : 0,
      }
    })

    res.json({ success: true, data: { date: dateParam, yesterdayDate, games } })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load quick results' })
  }
})

router.post(
  '/admin/quick-results',
  adminWriteLimiter,
  requireAdmin,
  async (req: AuthedRequest, res: Response) => {
    try {
      const gameId = typeof req.body?.game_id === 'string' ? req.body.game_id.trim() : ''
      const resultDate =
        typeof req.body?.result_date === 'string' ? req.body.result_date.trim() : ''
      const mode = req.body?.mode === 'immediate' ? 'immediate' : 'scheduled'
      const normalizedNum = normalizeTwoDigitNumber(req.body?.result_number)
      const hasExpectedVersion =
        req.body?.expected_version !== undefined &&
        req.body?.expected_version !== null &&
        Number.isInteger(Number(req.body.expected_version))
      const expectedVersion = hasExpectedVersion ? Number(req.body.expected_version) : null

      if (!gameId) {
        res.status(400).json({ success: false, error: 'game_id is required' })
        return
      }
      if (!isValidISODate(resultDate)) {
        res.status(400).json({ success: false, error: 'Valid YYYY-MM-DD result_date is required' })
        return
      }
      if (!normalizedNum) {
        res
          .status(400)
          .json({ success: false, error: 'Result number must be a 2-digit number (00–99)' })
        return
      }

      const oid = toObjectId(gameId)
      if (!oid) {
        res.status(400).json({ success: false, error: 'Invalid game_id' })
        return
      }

      const db = await connectDb()
      const game = await db.collection(COLLECTIONS.GAMES).findOne({ _id: oid })
      if (!game) {
        res.status(404).json({ success: false, error: 'Game not found' })
        return
      }

      const publishAt =
        mode === 'immediate'
          ? new Date().toISOString()
          : computeISTPublishAtISO(resultDate, game.result_time)

      const nowISO = new Date().toISOString()
      const collection = db.collection(COLLECTIONS.DAILY_RESULTS)

      let saved: any = null
      if (expectedVersion !== null) {
        if (expectedVersion === 0) {
          // Expect either no document yet or legacy document with version 0 / missing version
          const existing = await collection.findOne({ game_id: gameId, result_date: resultDate })
          if (existing && typeof existing.version === 'number' && existing.version > 0) {
            res.status(409).json({
              success: false,
              conflict: true,
              error: `Conflict: ${game.name} was already updated by another admin (current: ${existing.result_number}). Reloading latest data.`,
              data: serializeDoc(existing),
            })
            return
          }
          if (!existing) {
            try {
              const inserted = await collection.insertOne({
                game_id: gameId,
                result_date: resultDate,
                result_number: normalizedNum,
                publish_at: publishAt,
                status: 'published',
                version: 1,
                created_at: nowISO,
                updated_at: nowISO,
              })
              saved = await collection.findOne({ _id: inserted.insertedId })
            } catch (err: any) {
              if (err?.code === 11000) {
                const latest = await collection.findOne({
                  game_id: gameId,
                  result_date: resultDate,
                })
                res.status(409).json({
                  success: false,
                  conflict: true,
                  error: `Conflict: ${game.name} was simultaneously updated by another admin.`,
                  data: latest ? serializeDoc(latest) : null,
                })
                return
              }
              throw err
            }
          } else {
            saved = await collection.findOneAndUpdate(
              {
                _id: existing._id,
                $or: [{ version: 0 }, { version: { $exists: false } }],
              },
              {
                $set: {
                  result_number: normalizedNum,
                  publish_at: publishAt,
                  status: 'published',
                  updated_at: nowISO,
                },
                $inc: { version: 1 },
              },
              { returnDocument: 'after' }
            )
            if (!saved) {
              const latest = await collection.findOne({ game_id: gameId, result_date: resultDate })
              res.status(409).json({
                success: false,
                conflict: true,
                error: `Conflict: ${game.name} was modified concurrently. Please review latest value.`,
                data: latest ? serializeDoc(latest) : null,
              })
              return
            }
          }
        } else {
          saved = await collection.findOneAndUpdate(
            { game_id: gameId, result_date: resultDate, version: expectedVersion },
            {
              $set: {
                result_number: normalizedNum,
                publish_at: publishAt,
                status: 'published',
                updated_at: nowISO,
              },
              $inc: { version: 1 },
            },
            { returnDocument: 'after' }
          )
          if (!saved) {
            const latest = await collection.findOne({ game_id: gameId, result_date: resultDate })
            res.status(409).json({
              success: false,
              conflict: true,
              error: `Conflict: ${game.name} was updated by another admin (latest: ${latest?.result_number || '--'}).`,
              data: latest ? serializeDoc(latest) : null,
            })
            return
          }
        }
      } else {
        saved = await collection.findOneAndUpdate(
          { game_id: gameId, result_date: resultDate },
          {
            $set: {
              game_id: gameId,
              result_date: resultDate,
              result_number: normalizedNum,
              publish_at: publishAt,
              status: 'published',
              updated_at: nowISO,
            },
            $inc: { version: 1 },
            $setOnInsert: { created_at: nowISO },
          },
          { upsert: true, returnDocument: 'after' }
        )
      }

      invalidatePublicCache()

      await logAudit({
        username: req.user!.username,
        action: 'UPDATE',
        entity: 'daily_results',
        entityId: saved ? String(saved._id) : undefined,
        summary: `${game.name} (${resultDate}) = ${normalizedNum} [${mode}]`,
        req,
      })

      res.json({
        success: true,
        data: saved ? serializeDoc(saved) : null,
        message:
          mode === 'immediate'
            ? `${game.name} published immediately (${normalizedNum})`
            : `${game.name} scheduled for ${formatTime12h(game.result_time)} IST (${normalizedNum})`,
      })
    } catch (error: any) {
      res.status(500).json({ success: false, error: 'Failed to save result' })
    }
  }
)

// Games Manager
router.get('/admin/games', requireAdmin, async (_req: AuthedRequest, res: Response) => {
  try {
    const db = await connectDb()
    const docs = await db
      .collection(COLLECTIONS.GAMES)
      .find({})
      .sort({ display_order: 1, result_time: 1 })
      .toArray()
    res.json({ success: true, data: docs.map(serializeGame) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load games' })
  }
})

router.post('/admin/games', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const name = sanitizeText(req.body?.name).toUpperCase()
    const slug = toSlug(sanitizeText(req.body?.slug || name))
    const resultTime = normalizeTime24h(String(req.body?.result_time || ''))
    const placement = normalizeGamePlacement({
      show_in_hero: req.body?.show_in_hero,
      show_in_banner: req.body?.show_in_banner,
      table_section: req.body?.table_section,
      section_type: VALID_SECTIONS.has(req.body?.section_type)
        ? req.body.section_type
        : 'main_table_1',
    })
    const displayOrder = Number(req.body?.display_order) || 0
    const isActive = req.body?.is_active !== undefined ? Boolean(req.body.is_active) : true

    if (!name || name.length < 2) {
      res.status(400).json({ success: false, error: 'Location name is required' })
      return
    }
    if (!slug || !resultTime) {
      res
        .status(400)
        .json({ success: false, error: 'Valid slug and result_time (HH:MM) are required' })
      return
    }

    const db = await connectDb()
    const duplicate = await db.collection(COLLECTIONS.GAMES).findOne({
      $or: [{ slug }, { name }],
    })
    if (duplicate) {
      res.status(409).json({
        success: false,
        error: `Location "${name}" (${slug}) already exists. Toggle its Hero/Banner/Table flags instead of creating a duplicate.`,
      })
      return
    }

    const now = new Date().toISOString()
    const doc = {
      name,
      slug,
      result_time: resultTime,
      ...placement,
      display_order: displayOrder,
      is_active: isActive,
      created_at: now,
      updated_at: now,
    }
    const inserted = await db.collection(COLLECTIONS.GAMES).insertOne(doc)
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'CREATE',
      entity: 'games',
      entityId: String(inserted.insertedId),
      summary: `Created location ${name} (table=${placement.table_section}, hero=${placement.show_in_hero}, banner=${placement.show_in_banner}, active=${isActive})`,
      req,
    })
    res.status(201).json({
      success: true,
      data: { ...doc, id: String(inserted.insertedId) },
      message: `${name} stored ${isActive ? 'and enabled on frontend' : 'as hidden draft'}`,
    })
  } catch (error: any) {
    if (error?.code === 11000) {
      res.status(409).json({ success: false, error: 'Location already exists' })
      return
    }
    res.status(500).json({ success: false, error: error?.message || 'Failed to create location' })
  }
})

router.put('/admin/games', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.body?.id || ''))
    if (!oid) {
      res.status(400).json({ success: false, error: 'Valid location id is required' })
      return
    }

    const db = await connectDb()
    const existing = await db.collection(COLLECTIONS.GAMES).findOne({ _id: oid })
    if (!existing) {
      res.status(404).json({ success: false, error: 'Location not found' })
      return
    }

    const resultTime = normalizeTime24h(String(req.body?.result_time || existing.result_time))
    if (!resultTime) {
      res.status(400).json({ success: false, error: 'Valid result_time (HH:MM) is required' })
      return
    }

    // Preserve unique immutable slug & existing name unless explicitly verified unique
    const nextName = req.body?.name
      ? sanitizeText(req.body.name).toUpperCase()
      : existing.name

    const placement = normalizeGamePlacement({
      show_in_hero:
        req.body?.show_in_hero !== undefined
          ? Boolean(req.body.show_in_hero)
          : existing.show_in_hero ?? existing.section_type === 'hero_featured',
      show_in_banner:
        req.body?.show_in_banner !== undefined
          ? Boolean(req.body.show_in_banner)
          : existing.show_in_banner ?? existing.section_type === 'special_banner',
      table_section:
        req.body?.table_section !== undefined
          ? req.body.table_section
          : existing.table_section ??
            (existing.section_type === 'main_table_1' || existing.section_type === 'main_table_2'
              ? existing.section_type
              : 'none'),
      section_type: req.body?.section_type || existing.section_type,
    })

    const displayOrder =
      req.body?.display_order !== undefined ? Number(req.body.display_order) || 0 : existing.display_order || 0
    const isActive =
      req.body?.is_active !== undefined ? Boolean(req.body.is_active) : existing.is_active !== false

    const updated = await db.collection(COLLECTIONS.GAMES).findOneAndUpdate(
      { _id: oid },
      {
        $set: {
          name: nextName,
          slug: existing.slug, // Keep unique slug immutable
          result_time: resultTime,
          ...placement,
          display_order: displayOrder,
          is_active: isActive,
          updated_at: new Date().toISOString(),
        },
      },
      { returnDocument: 'after' }
    )

    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'games',
      entityId: req.body.id,
      summary: `Updated ${nextName} (active=${isActive}, hero=${placement.show_in_hero}, banner=${placement.show_in_banner}, table=${placement.table_section})`,
      req,
    })
    res.json({
      success: true,
      data: updated ? serializeGame(updated) : null,
      message: `${nextName} updated successfully`,
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to update location' })
  }
})

router.patch('/admin/games', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const db = await connectDb()
    const now = new Date().toISOString()

    // Single-record quick toggle (is_active / show_in_hero / show_in_banner / table_section)
    if (req.body?.id && !Array.isArray(req.body?.items)) {
      const oid = toObjectId(String(req.body.id))
      if (!oid) {
        res.status(400).json({ success: false, error: 'Valid location id required' })
        return
      }
      const existing = await db.collection(COLLECTIONS.GAMES).findOne({ _id: oid })
      if (!existing) {
        res.status(404).json({ success: false, error: 'Location not found' })
        return
      }
      const current = serializeGame(existing)
      const placement = normalizeGamePlacement({
        show_in_hero:
          req.body.show_in_hero !== undefined ? Boolean(req.body.show_in_hero) : current.show_in_hero,
        show_in_banner:
          req.body.show_in_banner !== undefined
            ? Boolean(req.body.show_in_banner)
            : current.show_in_banner,
        table_section:
          req.body.table_section !== undefined ? req.body.table_section : current.table_section,
      })
      const isActive =
        req.body.is_active !== undefined ? Boolean(req.body.is_active) : current.is_active
      const updated = await db.collection(COLLECTIONS.GAMES).findOneAndUpdate(
        { _id: oid },
        {
          $set: {
            ...placement,
            is_active: isActive,
            updated_at: now,
          },
        },
        { returnDocument: 'after' }
      )
      invalidatePublicCache({ configChanged: true })
      await logAudit({
        username: req.user!.username,
        action: 'UPDATE',
        entity: 'games',
        entityId: String(req.body.id),
        summary: `Toggled ${current.name} (active=${isActive}, hero=${placement.show_in_hero}, banner=${placement.show_in_banner}, table=${placement.table_section})`,
        req,
      })
      res.json({
        success: true,
        data: updated ? serializeGame(updated) : null,
        message: `${current.name} updated`,
      })
      return
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : []
    if (items.length === 0) {
      res.status(400).json({ success: false, error: 'items array or id is required' })
      return
    }
    await Promise.all(
      items.map((item: any, idx: number) => {
        const oid = toObjectId(String(item.id || ''))
        if (!oid) return Promise.resolve()
        return db.collection(COLLECTIONS.GAMES).updateOne(
          { _id: oid },
          {
            $set: {
              display_order: typeof item.display_order === 'number' ? item.display_order : idx + 1,
              updated_at: now,
            },
          }
        )
      })
    )
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'REORDER',
      entity: 'games',
      summary: `Reordered ${items.length} locations`,
      req,
    })
    res.json({ success: true, message: 'Display order updated' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to update locations' })
  }
})

router.delete('/admin/games', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const id = String(req.query.id || '')
    const oid = toObjectId(id)
    if (!oid) {
      res.status(400).json({ success: false, error: 'Valid game id required' })
      return
    }
    const db = await connectDb()
    await Promise.all([
      db.collection(COLLECTIONS.GAMES).deleteOne({ _id: oid }),
      db.collection(COLLECTIONS.DAILY_RESULTS).deleteMany({ game_id: id }),
    ])
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'DELETE',
      entity: 'games',
      entityId: id,
      summary: `Deleted game ${id}`,
      req,
    })
    res.json({ success: true, message: 'Game deleted successfully' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to delete game' })
  }
})

// Khaiwal Cards Manager
function parseKhaiwalBody(body: any) {
  const headerTag = sanitizeText(body?.header_tag || '--सीधे सट्टा कंपनी का No 1 खाईवाल--')
  const name = sanitizeText(body?.name || '').toUpperCase()
  const crownCount = Math.min(3, Math.max(1, Number(body?.crown_count) || 2))
  const ctaLabel = sanitizeText(body?.cta_label || 'Game play करने के लिये नीचे लिंक पर क्लिक करे')
  const ctaUrl = sanitizeText(body?.cta_url || '')
  const displayOrder = Number(body?.display_order) || 0
  const isActive = body?.is_active !== undefined ? Boolean(body.is_active) : true
  const timings = Array.isArray(body?.timings)
    ? body.timings
        .map((t: any) => ({
          label: sanitizeText(t?.label || ''),
          time: sanitizeText(t?.time || ''),
        }))
        .filter((t: { label: string; time: string }) => t.label && t.time)
    : []

  if (!name || name.length < 2) return { error: 'Khaiwal name is required' }
  if (!ctaUrl || !isValidHttpUrl(ctaUrl)) return { error: 'Valid HTTP/HTTPS CTA URL is required' }
  if (timings.length === 0) return { error: 'At least one timing row is required' }

  return {
    payload: {
      header_tag: headerTag,
      name,
      crown_count: crownCount,
      timings,
      cta_label: ctaLabel,
      cta_url: ctaUrl,
      display_order: displayOrder,
      is_active: isActive,
    },
  }
}

router.get('/admin/khaiwals', requireAdmin, async (_req: AuthedRequest, res: Response) => {
  try {
    const db = await connectDb()
    const docs = await db
      .collection(COLLECTIONS.KHAIWAL_CARDS)
      .find({})
      .sort({ display_order: 1, created_at: 1 })
      .toArray()
    res.json({ success: true, data: docs.map(serializeDoc) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load Khaiwals' })
  }
})

router.post('/admin/khaiwals', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const parsed = parseKhaiwalBody(req.body)
    if (parsed.error || !parsed.payload) {
      res.status(400).json({ success: false, error: parsed.error })
      return
    }
    const db = await connectDb()
    const now = new Date().toISOString()
    const doc = { ...parsed.payload, created_at: now, updated_at: now }
    const inserted = await db.collection(COLLECTIONS.KHAIWAL_CARDS).insertOne(doc)
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'CREATE',
      entity: 'khaiwal_cards',
      entityId: String(inserted.insertedId),
      summary: `Created Khaiwal card "${doc.name}"`,
      req,
    })
    res.status(201).json({
      success: true,
      data: { ...doc, id: String(inserted.insertedId) },
      message: 'Khaiwal card created',
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to create Khaiwal' })
  }
})

router.put('/admin/khaiwals', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.body?.id || ''))
    const parsed = parseKhaiwalBody(req.body)
    if (!oid || parsed.error || !parsed.payload) {
      res.status(400).json({ success: false, error: parsed.error || 'Valid Khaiwal id required' })
      return
    }
    const db = await connectDb()
    const updated = await db
      .collection(COLLECTIONS.KHAIWAL_CARDS)
      .findOneAndUpdate(
        { _id: oid },
        { $set: { ...parsed.payload, updated_at: new Date().toISOString() } },
        { returnDocument: 'after' }
      )
    if (!updated) {
      res.status(404).json({ success: false, error: 'Khaiwal card not found' })
      return
    }
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'khaiwal_cards',
      entityId: String(req.body.id),
      summary: `Updated Khaiwal card "${parsed.payload.name}"`,
      req,
    })
    res.json({ success: true, data: serializeDoc(updated), message: 'Khaiwal card updated' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to update Khaiwal' })
  }
})

router.delete('/admin/khaiwals', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.query.id || ''))
    if (!oid) {
      res.status(400).json({ success: false, error: 'Valid id required' })
      return
    }
    const db = await connectDb()
    await db.collection(COLLECTIONS.KHAIWAL_CARDS).deleteOne({ _id: oid })
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'DELETE',
      entity: 'khaiwal_cards',
      entityId: String(req.query.id),
      summary: `Deleted Khaiwal card ${req.query.id}`,
      req,
    })
    res.json({ success: true, message: 'Khaiwal card deleted' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to delete Khaiwal' })
  }
})

// Site Config
router.get('/admin/site-config', requireAdmin, async (_req: AuthedRequest, res: Response) => {
  try {
    const db = await connectDb()
    const doc = await db.collection(COLLECTIONS.SITE_CONFIG).findOne({ _id: 'main' as any })
    res.json({ success: true, data: doc ? serializeDoc(doc) : {} })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to fetch site config' })
  }
})

router.put('/admin/site-config', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const body = req.body || {}
    for (const key of ['whatsapp_channel_url', 'contact_whatsapp_url', 'contact_telegram_url']) {
      const val = sanitizeText(body[key] || '')
      if (val && !isValidHttpUrl(val)) {
        res.status(400).json({ success: false, error: `${key} must be a valid HTTP/HTTPS URL` })
        return
      }
    }

    const payload = {
      site_title: sanitizeText(body.site_title || 'A7SATTA OFFICIAL'),
      site_logo_text: sanitizeText(body.site_logo_text || 'A7SATTA'),
      marquee_text: sanitizeText(body.marquee_text || ''),
      hero_top_hindi_tagline: sanitizeText(body.hero_top_hindi_tagline || ''),
      whatsapp_promo_text: sanitizeText(body.whatsapp_promo_text || ''),
      whatsapp_channel_url: sanitizeText(body.whatsapp_channel_url || ''),
      highlight_notice_1: sanitizeText(body.highlight_notice_1 || ''),
      highlight_notice_1_url: sanitizeText(body.highlight_notice_1_url || ''),
      highlight_notice_2: sanitizeText(body.highlight_notice_2 || ''),
      highlight_notice_2_url: sanitizeText(body.highlight_notice_2_url || ''),
      contact_greeting: sanitizeText(body.contact_greeting || ''),
      contact_description: sanitizeText(body.contact_description || ''),
      contact_person_name: sanitizeText(body.contact_person_name || 'ARUN BHAI'),
      contact_warning_note: sanitizeText(body.contact_warning_note || ''),
      contact_whatsapp_url: sanitizeText(body.contact_whatsapp_url || ''),
      contact_telegram_url: sanitizeText(body.contact_telegram_url || ''),
      default_chart_year: Number(body.default_chart_year) || 2026,
      footer_copyright: sanitizeText(body.footer_copyright || ''),
      footer_disclaimer: sanitizeText(body.footer_disclaimer || ''),
      seo_title: sanitizeText(body.seo_title || ''),
      seo_description: sanitizeText(body.seo_description || ''),
      seo_keywords: sanitizeText(body.seo_keywords || ''),
      updated_at: new Date().toISOString(),
    }

    if (!payload.site_title || payload.site_title.length < 2) {
      res.status(400).json({ success: false, error: 'Site title is required' })
      return
    }

    const db = await connectDb()
    const saved = await db
      .collection(COLLECTIONS.SITE_CONFIG)
      .findOneAndUpdate(
        { _id: 'main' as any },
        { $set: payload },
        { upsert: true, returnDocument: 'after' }
      )
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'site_config',
      entityId: 'main',
      summary: `Updated site_config (${payload.site_title})`,
      req,
    })
    res.json({
      success: true,
      data: saved ? serializeDoc(saved) : payload,
      message: 'Site configuration saved',
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to save site config' })
  }
})

// Info Blocks
router.get('/admin/info-blocks', requireAdmin, async (_req: AuthedRequest, res: Response) => {
  try {
    const db = await connectDb()
    const docs = await db
      .collection(COLLECTIONS.INFO_BLOCKS)
      .find({})
      .sort({ display_order: 1 })
      .toArray()
    res.json({ success: true, data: docs.map(serializeDoc) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load info blocks' })
  }
})

router.post('/admin/info-blocks', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const title = sanitizeText(req.body?.title || '')
    const content = sanitizeText(req.body?.content || '')
    if (title.length < 3 || content.length < 10) {
      res.status(400).json({ success: false, error: 'Title and content are required' })
      return
    }
    const db = await connectDb()
    const doc = {
      title,
      content,
      display_order: Number(req.body?.display_order) || 0,
      is_active: req.body?.is_active !== undefined ? Boolean(req.body.is_active) : true,
      created_at: new Date().toISOString(),
    }
    const inserted = await db.collection(COLLECTIONS.INFO_BLOCKS).insertOne(doc)
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'CREATE',
      entity: 'info_blocks',
      entityId: String(inserted.insertedId),
      summary: `Created info block "${title}"`,
      req,
    })
    res.status(201).json({ success: true, data: { ...doc, id: String(inserted.insertedId) } })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to save info block' })
  }
})

router.put('/admin/info-blocks', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.body?.id || ''))
    const title = sanitizeText(req.body?.title || '')
    const content = sanitizeText(req.body?.content || '')
    if (!oid || title.length < 3 || content.length < 10) {
      res.status(400).json({ success: false, error: 'Valid id, title, and content required' })
      return
    }
    const db = await connectDb()
    const updated = await db.collection(COLLECTIONS.INFO_BLOCKS).findOneAndUpdate(
      { _id: oid },
      {
        $set: {
          title,
          content,
          display_order: Number(req.body?.display_order) || 0,
          is_active: req.body?.is_active !== undefined ? Boolean(req.body.is_active) : true,
          updated_at: new Date().toISOString(),
        },
      },
      { returnDocument: 'after' }
    )
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'info_blocks',
      entityId: String(req.body.id),
      summary: `Updated info block "${title}"`,
      req,
    })
    res.json({ success: true, data: updated ? serializeDoc(updated) : null })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to update info block' })
  }
})

router.delete('/admin/info-blocks', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const oid = toObjectId(String(req.query.id || ''))
    if (!oid) {
      res.status(400).json({ success: false, error: 'Valid id required' })
      return
    }
    const db = await connectDb()
    await db.collection(COLLECTIONS.INFO_BLOCKS).deleteOne({ _id: oid })
    invalidatePublicCache({ configChanged: true })
    await logAudit({
      username: req.user!.username,
      action: 'DELETE',
      entity: 'info_blocks',
      entityId: String(req.query.id),
      summary: `Deleted info block ${req.query.id}`,
      req,
    })
    res.json({ success: true, message: 'Info block deleted' })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to delete info block' })
  }
})

// Bulk Chart Editor
router.get('/admin/bulk-chart', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const gameId = String(req.query.game_id || '').trim()
    const month = parseInt(String(req.query.month || ''), 10)
    const year = parseInt(String(req.query.year || ''), 10)

    if (
      !gameId ||
      Number.isNaN(month) ||
      Number.isNaN(year) ||
      month < 1 ||
      month > 12 ||
      year < 2000 ||
      year > 2100
    ) {
      res.status(400).json({ success: false, error: 'Valid game_id, month (1-12), and year (2000-2100) required' })
      return
    }

    const mm = String(month).padStart(2, '0')
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const startDate = `${year}-${mm}-01`
    const endDate = `${year}-${mm}-${String(daysInMonth).padStart(2, '0')}`

    const db = await connectDb()
    const rows = await db
      .collection(COLLECTIONS.DAILY_RESULTS)
      .find({ game_id: gameId, result_date: { $gte: startDate, $lte: endDate } })
      .toArray()

    const byDate = new Map<string, any>()
    for (const r of rows) byDate.set(r.result_date, r)

    const days = Array.from({ length: daysInMonth }, (_, idx) => {
      const dd = String(idx + 1).padStart(2, '0')
      const isoDate = `${year}-${mm}-${dd}`
      const existing = byDate.get(isoDate)
      return {
        day: dd,
        result_date: isoDate,
        result_number: existing?.result_number || '',
        status: existing?.status || 'pending',
      }
    })

    res.json({ success: true, data: { game_id: gameId, month, year, days } })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load bulk grid' })
  }
})

router.post('/admin/bulk-chart', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const gameId = String(req.body?.game_id || '').trim()
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : []
    if (!gameId || entries.length === 0) {
      res.status(400).json({ success: false, error: 'game_id and entries array are required' })
      return
    }

    const oid = toObjectId(gameId)
    if (!oid) {
      res.status(400).json({ success: false, error: 'Invalid game_id' })
      return
    }

    const db = await connectDb()
    const game = await db.collection(COLLECTIONS.GAMES).findOne({ _id: oid })
    if (!game) {
      res.status(404).json({ success: false, error: 'Game not found' })
      return
    }

    const ops: any[] = []
    const nowISO = new Date().toISOString()

    for (const entry of entries) {
      const resultDate = String(entry?.result_date || '').trim()
      if (!isValidISODate(resultDate)) {
        res
          .status(400)
          .json({ success: false, error: `Invalid calendar date "${resultDate}"` })
        return
      }
      const rawNum = String(entry?.result_number ?? '').trim()
      if (!rawNum) {
        ops.push({ deleteOne: { filter: { game_id: gameId, result_date: resultDate } } })
        continue
      }
      const normalized = normalizeTwoDigitNumber(rawNum)
      if (!normalized) {
        res
          .status(400)
          .json({ success: false, error: `Invalid number "${rawNum}" for ${resultDate}` })
        return
      }
      ops.push({
        updateOne: {
          filter: { game_id: gameId, result_date: resultDate },
          update: {
            $set: {
              game_id: gameId,
              result_date: resultDate,
              result_number: normalized,
              publish_at: computeISTPublishAtISO(resultDate, game.result_time),
              status: 'published',
              updated_at: nowISO,
            },
            $inc: { version: 1 },
            $setOnInsert: { created_at: nowISO },
          },
          upsert: true,
        },
      })
    }

    if (ops.length > 0) {
      await db.collection(COLLECTIONS.DAILY_RESULTS).bulkWrite(ops, { ordered: false })
      invalidatePublicCache()
    }

    await logAudit({
      username: req.user!.username,
      action: 'UPDATE',
      entity: 'daily_results',
      entityId: gameId,
      summary: `Bulk edited ${ops.length} entries for ${game.name}`,
      req,
    })

    res.json({ success: true, message: `Saved ${ops.length} historical entries for ${game.name}` })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Bulk save failed' })
  }
})

// Dashboard & Audit Logs
router.get('/admin/dashboard', requireAdmin, async (_req: AuthedRequest, res: Response) => {
  try {
    const db = await connectDb()
    const [
      totalCategories,
      activeCategories,
      publishedRecords,
      unpublishedRecords,
      totalBlogs,
      publishedBlogs,
      activeKhaiwals,
      activeFaqs,
      recentlyUpdatedRecords,
      recentActivity,
    ] = await Promise.all([
      db.collection(COLLECTIONS.GAMES).countDocuments({}),
      db.collection(COLLECTIONS.GAMES).countDocuments({ is_active: true }),
      db.collection(COLLECTIONS.DAILY_RESULTS).countDocuments({ status: 'published' }),
      db.collection(COLLECTIONS.DAILY_RESULTS).countDocuments({ status: { $ne: 'published' } }),
      db.collection(COLLECTIONS.BLOGS).countDocuments({}),
      db.collection(COLLECTIONS.BLOGS).countDocuments({ is_published: true }),
      db.collection(COLLECTIONS.KHAIWAL_CARDS).countDocuments({ is_active: true }),
      db.collection(COLLECTIONS.FAQS).countDocuments({ is_active: true }),
      db.collection(COLLECTIONS.DAILY_RESULTS).find({}).sort({ updated_at: -1 }).limit(8).toArray(),
      db.collection(COLLECTIONS.AUDIT_LOGS).find({}).sort({ created_at: -1 }).limit(15).toArray(),
    ])

    res.json({
      success: true,
      data: {
        stats: {
          totalCategories,
          activeCategories,
          publishedRecords,
          unpublishedRecords,
          totalBlogs,
          publishedBlogs,
          activeKhaiwals,
          activeFaqs,
        },
        recentlyUpdatedRecords: recentlyUpdatedRecords.map(serializeDoc),
        recentActivity: recentActivity.map(serializeDoc),
      },
    })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load dashboard' })
  }
})

router.get('/admin/audit-logs', requireAdmin, async (req: AuthedRequest, res: Response) => {
  try {
    const entity = sanitizeText(req.query.entity || '')
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '30'), 10) || 30))
    const db = await connectDb()
    const logs = await db
      .collection(COLLECTIONS.AUDIT_LOGS)
      .find(entity ? { entity } : {})
      .sort({ created_at: -1 })
      .limit(limit)
      .toArray()
    res.json({ success: true, data: logs.map(serializeDoc) })
  } catch (error: any) {
    res.status(500).json({ success: false, error: error?.message || 'Failed to load audit logs' })
  }
})

export default router
