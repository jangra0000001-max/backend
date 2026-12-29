import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { ObjectId } from 'mongodb'
import jwt from 'jsonwebtoken'
import app from '../src/server'
import { COLLECTIONS, setDbForTesting } from '../src/db'
import {
  computeISTPublishAtISO,
  computeSmartCacheTtlMs,
  getISTDateISO,
  isBeforeISTNoon,
  isResultPubliclyVisible,
  normalizeTwoDigitNumber,
} from '../src/utils/ist'
import { enrichGamesWithDailyResults } from '../src/services/portal.service'
import { invalidatePublicCache } from '../src/utils/cache'
import { clearRateLimitBuckets, getJwtSecret } from '../src/middleware/auth'

class InMemoryCollection {
  docs: Record<string, any>[] = []

  private matches(doc: Record<string, any>, filter: Record<string, any> = {}): boolean {
    for (const [key, cond] of Object.entries(filter)) {
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((sub) => this.matches(doc, sub))) return false
        continue
      }
      const val = doc[key]
      if (cond instanceof ObjectId) {
        if (String(val) !== String(cond)) return false
        continue
      }
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, opVal] of Object.entries(cond)) {
          if (op === '$in' && Array.isArray(opVal)) {
            if (!opVal.includes(val)) return false
          } else if (op === '$gte') {
            if (val === undefined || val < opVal) return false
          } else if (op === '$lte') {
            if (val === undefined || val > opVal) return false
          } else if (op === '$ne') {
            if (val === opVal) return false
          } else if (op === '$exists') {
            if (Boolean(val !== undefined) !== Boolean(opVal)) return false
          }
        }
      } else if (String(val) !== String(cond) && val !== cond) {
        return false
      }
    }
    return true
  }

  private applyUpdate(doc: Record<string, any>, update: Record<string, any>, isInsert: boolean) {
    if (update.$set) Object.assign(doc, update.$set)
    if (isInsert && update.$setOnInsert) Object.assign(doc, update.$setOnInsert)
    if (update.$inc) {
      for (const [k, delta] of Object.entries(update.$inc)) {
        doc[k] = (typeof doc[k] === 'number' ? doc[k] : 0) + Number(delta)
      }
    }
  }

  async createIndex() {
    return 'ok'
  }
  async findOne(filter: Record<string, any> = {}) {
    return this.docs.find((d) => this.matches(d, filter)) || null
  }
  find(filter: Record<string, any> = {}) {
    let rows = this.docs.filter((d) => this.matches(d, filter))
    const cursor = {
      sort(spec: Record<string, number>) {
        const entries = Object.entries(spec)
        rows = [...rows].sort((a, b) => {
          for (const [k, dir] of entries) {
            const av = a[k] ?? ''
            const bv = b[k] ?? ''
            if (av < bv) return dir >= 0 ? -1 : 1
            if (av > bv) return dir >= 0 ? 1 : -1
          }
          return 0
        })
        return cursor
      },
      skip(n: number) {
        rows = rows.slice(n)
        return cursor
      },
      limit(n: number) {
        rows = rows.slice(0, n)
        return cursor
      },
      async toArray() {
        return rows.map((r) => ({ ...r }))
      },
    }
    return cursor
  }
  aggregate(pipeline: Record<string, any>[]) {
    let rows = [...this.docs]
    for (const stage of pipeline) {
      if (stage.$match) {
        rows = rows.filter((d) => this.matches(d, stage.$match))
      } else if (stage.$project) {
        rows = rows.map((d) => {
          const out: Record<string, any> = {}
          for (const [k, expr] of Object.entries(stage.$project)) {
            if (expr && typeof expr === 'object' && '$substr' in (expr as any)) {
              const [field, start, len] = (expr as any).$substr
              out[k] = String(d[String(field).slice(1)] || '').slice(start, start + len)
            } else {
              out[k] = d[k]
            }
          }
          return out
        })
      } else if (stage.$group) {
        const groups = new Map<string, any>()
        for (const d of rows) {
          const idSpec = stage.$group._id
          let groupId: any
          if (typeof idSpec === 'string' && idSpec.startsWith('$')) {
            groupId = d[idSpec.slice(1)]
          } else if (idSpec && typeof idSpec === 'object') {
            groupId = {}
            for (const [gk, gv] of Object.entries(idSpec)) {
              if (typeof gv === 'string' && gv.startsWith('$')) {
                groupId[gk] = d[gv.slice(1)]
              } else if (gv && typeof gv === 'object' && '$substr' in (gv as any)) {
                const [field, start, len] = (gv as any).$substr
                groupId[gk] = String(d[String(field).slice(1)] || '').slice(start, start + len)
              }
            }
          }
          groups.set(JSON.stringify(groupId), { _id: groupId })
        }
        rows = Array.from(groups.values())
      }
    }
    return {
      async toArray() {
        return rows
      },
    }
  }
  async countDocuments(filter: Record<string, any> = {}) {
    return this.docs.filter((d) => this.matches(d, filter)).length
  }
  async insertOne(doc: Record<string, any>) {
    const _id = doc._id ?? new ObjectId()
    this.docs.push({ ...doc, _id })
    return { insertedId: _id }
  }
  async updateOne(
    filter: Record<string, any>,
    update: Record<string, any>,
    opts?: { upsert?: boolean }
  ) {
    const existing = this.docs.find((d) => this.matches(d, filter))
    if (existing) {
      this.applyUpdate(existing, update, false)
      return { matchedCount: 1, modifiedCount: 1 }
    }
    if (opts?.upsert) {
      const next: Record<string, any> = { _id: new ObjectId(), ...filter }
      this.applyUpdate(next, update, true)
      this.docs.push(next)
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 }
    }
    return { matchedCount: 0, modifiedCount: 0 }
  }
  async findOneAndUpdate(
    filter: Record<string, any>,
    update: Record<string, any>,
    opts?: { upsert?: boolean; returnDocument?: 'before' | 'after' }
  ) {
    const existing = this.docs.find((d) => this.matches(d, filter))
    if (existing) {
      this.applyUpdate(existing, update, false)
      return { ...existing }
    }
    if (opts?.upsert) {
      const next: Record<string, any> = { _id: new ObjectId() }
      for (const [k, v] of Object.entries(filter)) {
        if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof ObjectId)) {
          next[k] = v
        }
      }
      this.applyUpdate(next, update, true)
      this.docs.push(next)
      return { ...next }
    }
    return null
  }
  async deleteOne(filter: Record<string, any>) {
    const idx = this.docs.findIndex((d) => this.matches(d, filter))
    if (idx >= 0) {
      this.docs.splice(idx, 1)
      return { deletedCount: 1 }
    }
    return { deletedCount: 0 }
  }
  async deleteMany(filter: Record<string, any>) {
    const beforeLen = this.docs.length
    this.docs = this.docs.filter((d) => !this.matches(d, filter))
    return { deletedCount: beforeLen - this.docs.length }
  }
  async bulkWrite(ops: any[]) {
    for (const op of ops) {
      if (op.deleteOne) await this.deleteOne(op.deleteOne.filter)
      else if (op.updateOne) {
        await this.updateOne(op.updateOne.filter, op.updateOne.update, {
          upsert: op.updateOne.upsert,
        })
      }
    }
    return { ok: 1 }
  }
}

class InMemoryDb {
  private map = new Map<string, InMemoryCollection>()
  collection(name: string) {
    if (!this.map.has(name)) this.map.set(name, new InMemoryCollection())
    return this.map.get(name)!
  }
  reset() {
    this.map.clear()
  }
}

const fakeDb = new InMemoryDb()
let adminToken = ''
let viewerToken = ''
let disawerId = ''
let galiId = ''

beforeAll(() => {
  setDbForTesting(fakeDb as any)
  adminToken = jwt.sign({ userId: 'admin-1', username: 'admin', role: 'admin' }, getJwtSecret(), {
    expiresIn: '1h',
  })
  viewerToken = jwt.sign(
    { userId: 'viewer-1', username: 'viewer', role: 'viewer' },
    getJwtSecret(),
    { expiresIn: '1h' }
  )
})

afterAll(() => {
  setDbForTesting(null)
})

beforeEach(async () => {
  fakeDb.reset()
  invalidatePublicCache({ configChanged: true })
  clearRateLimitBuckets()
  delete process.env.INTERNAL_PROXY_SECRET

  const disawerOid = new ObjectId()
  const galiOid = new ObjectId()
  disawerId = String(disawerOid)
  galiId = String(galiOid)

  await fakeDb.collection(COLLECTIONS.GAMES).insertOne({
    _id: disawerOid,
    name: 'DISAWER',
    slug: 'disawer',
    result_time: '05:15:00',
    section_type: 'main_table_1',
    show_in_hero: true,
    show_in_banner: true,
    table_section: 'main_table_1',
    display_order: 1,
    is_active: true,
  })
  await fakeDb.collection(COLLECTIONS.GAMES).insertOne({
    _id: galiOid,
    name: 'GALI',
    slug: 'gali',
    result_time: '23:30:00',
    section_type: 'main_table_2',
    show_in_hero: false,
    show_in_banner: true,
    table_section: 'main_table_2',
    display_order: 2,
    is_active: true,
  })
})

describe('Backend API, IST Rollover, Caching, Concurrency & Security (Vitest + Supertest)', () => {
  it('1. handles IST midnight rollover boundaries and fail-closed publish_at', () => {
    expect(getISTDateISO(0, new Date('2026-12-08T18:29:59.000Z'))).toBe('2026-12-08')
    expect(getISTDateISO(0, new Date('2026-12-08T18:30:00.000Z'))).toBe('2026-12-09')
    expect(getISTDateISO(-1, new Date('2026-12-08T18:30:00.000Z'))).toBe('2026-12-08')
    expect(computeISTPublishAtISO('2026-12-09', '01:30:00')).toBe('2026-12-08T20:00:00.000Z')

    const disawerISO = computeISTPublishAtISO('2026-12-09', '05:15:00')
    expect(disawerISO).toBe('2026-12-08T23:45:00.000Z')
    expect(
      isResultPubliclyVisible(
        { status: 'published', result_number: '04', publish_at: disawerISO },
        new Date('2026-12-08T23:44:59.000Z')
      )
    ).toBe(false)
    expect(
      isResultPubliclyVisible(
        { status: 'published', result_number: '04', publish_at: disawerISO },
        new Date('2026-12-08T23:45:00.000Z')
      )
    ).toBe(true)
    expect(isResultPubliclyVisible({ status: 'published', result_number: '04' })).toBe(false)
    expect(
      computeSmartCacheTtlMs(
        [{ status: 'published', publish_at: '2026-12-08T23:45:00.000Z' }],
        30_000,
        new Date('2026-12-08T23:44:55.000Z')
      )
    ).toBe(5000)
  })

  it('2. updates /api/portal, /api/portal/live (with ETag invalidation), and /api/charts/monthly on publish', async () => {
    const todayIST = getISTDateISO(0)
    const yesterdayIST = getISTDateISO(-1)
    const year = Number(todayIST.slice(0, 4))
    const month = Number(todayIST.slice(5, 7))

    await fakeDb.collection(COLLECTIONS.DAILY_RESULTS).insertOne({
      game_id: disawerId,
      result_date: yesterdayIST,
      result_number: '07',
      status: 'published',
      publish_at: new Date(Date.now() - 86_400_000).toISOString(),
      version: 1,
    })

    const live1 = await request(app).get('/api/portal/live').expect(200)
    const etag1 = live1.headers['etag']
    expect(etag1).toBeTruthy()
    expect(live1.body.data.allGames.find((g: any) => g.slug === 'disawer').is_waiting).toBe(true)

    await request(app).get('/api/portal/live').set('If-None-Match', etag1).expect(304)

    const pub = await request(app)
      .post('/api/admin/quick-results')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        game_id: disawerId,
        result_date: todayIST,
        result_number: '04',
        mode: 'immediate',
        expected_version: 0,
      })
      .expect(200)
    expect(pub.body.data.result_number).toBe('04')
    expect(pub.body.data.version).toBe(1)

    const live2 = await request(app).get('/api/portal/live').set('If-None-Match', etag1).expect(200)
    const disawerAfter = live2.body.data.allGames.find((g: any) => g.slug === 'disawer')
    expect(disawerAfter.today_result).toBe('04')
    expect(disawerAfter.yesterday_result).toBe('07')

    const monthly = await request(app)
      .get(`/api/charts/monthly?month=${month}&year=${year}`)
      .expect(200)
    const todayRow = monthly.body.data.rows.find((r: any) => r.isoDate === todayIST)
    expect(todayRow.values[disawerId]).toBe('04')
    expect(todayRow.values[galiId]).toBe('-')
    expect(monthly.body.data.table1Games.map((g: any) => g.id)).not.toContain(galiId)
    expect(monthly.body.data.table2Games.map((g: any) => g.id)).toContain(galiId)
  })

  it('3. preserves leading zeros ("00"-"09") and rejects malformed numbers', async () => {
    for (let i = 0; i <= 9; i++) {
      expect(normalizeTwoDigitNumber(String(i))).toBe(`0${i}`)
    }
    expect(normalizeTwoDigitNumber(NaN)).toBeNull()
    expect(normalizeTwoDigitNumber('005')).toBeNull()

    const todayIST = getISTDateISO(0)
    const res00 = await request(app)
      .post('/api/admin/quick-results')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ game_id: disawerId, result_date: todayIST, result_number: '00', mode: 'immediate' })
      .expect(200)
    expect(res00.body.data.result_number).toBe('00')

    await request(app)
      .post('/api/admin/quick-results')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ game_id: disawerId, result_date: todayIST, result_number: '105', mode: 'immediate' })
      .expect(400)
  })

  it('4. filters leap year, future months, missing dates, and rejects invalid bulk dates', async () => {
    await fakeDb.collection(COLLECTIONS.DAILY_RESULTS).insertOne({
      game_id: disawerId,
      result_date: '2024-02-29',
      result_number: '09',
      status: 'published',
      publish_at: computeISTPublishAtISO('2024-02-29', '05:15:00'),
      version: 1,
    })

    const leap = await request(app).get('/api/charts/monthly?month=2&year=2024').expect(200)
    expect(leap.body.data.rows).toHaveLength(29)
    expect(leap.body.data.rows[28].values[disawerId]).toBe('09')
    expect(leap.body.data.rows[0].values[disawerId]).toBe('-')

    const future = await request(app).get('/api/charts/monthly?month=12&year=2099').expect(200)
    expect(future.body.data.rows).toHaveLength(0)

    await request(app)
      .post('/api/admin/bulk-chart')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ game_id: disawerId, entries: [{ result_date: '2026-02-29', result_number: '12' }] })
      .expect(400)
  })

  it('5. rejects 401/403 unauthorized mutations, NoSQL operators, and 409 stale version conflicts', async () => {
    const todayIST = getISTDateISO(0)

    await request(app)
      .post('/api/admin/quick-results')
      .send({ game_id: disawerId, result_date: todayIST, result_number: '11' })
      .expect(401)

    await request(app)
      .post('/api/admin/quick-results')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ game_id: disawerId, result_date: todayIST, result_number: '11' })
      .expect(403)

    await request(app)
      .post('/api/auth/login')
      .send({ username: { $ne: '' }, password: { $gt: '' } })
      .expect(400)

    await request(app)
      .post('/api/admin/quick-results')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        game_id: disawerId,
        result_date: todayIST,
        result_number: '22',
        mode: 'immediate',
        expected_version: 0,
      })
      .expect(200)

    const conflict = await request(app)
      .post('/api/admin/quick-results')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        game_id: disawerId,
        result_date: todayIST,
        result_number: '99',
        mode: 'immediate',
        expected_version: 0,
      })
      .expect(409)
    expect(conflict.body.conflict).toBe(true)
    expect(conflict.body.data.result_number).toBe('22')
  })

  it('6. enforces INTERNAL_PROXY_SECRET when configured and returns 400 on malformed JSON', async () => {
    process.env.INTERNAL_PROXY_SECRET = 'super-secret-test-key'

    await request(app).get('/api/portal/live').expect(403)
    await request(app)
      .get('/api/portal/live')
      .set('x-internal-proxy-secret', 'super-secret-test-key')
      .expect(200)

    await request(app)
      .post('/api/auth/login')
      .set('x-internal-proxy-secret', 'super-secret-test-key')
      .set('Content-Type', 'application/json')
      .send('{"badJson":')
      .expect(400)
  })

  it('7. supports optional dynamic rate_list_title and rates on Khaiwal cards', async () => {
    // Without rates -> backward-compatible, stores empty array
    const noRateRes = await request(app)
      .post('/api/admin/khaiwals')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'ALPHA KHAIWAL',
        cta_url: 'https://wa.me/919999999999',
        timings: [{ label: 'GALI', time: '11:25 pm' }],
        display_order: 1,
      })
      .expect(201)
    expect(noRateRes.body.data.rates).toEqual([])
    expect(noRateRes.body.data.rate_list_title).toBe('')

    // With rates -> sanitizes, strips empty rows, and exposes on /api/portal
    const withRateRes = await request(app)
      .post('/api/admin/khaiwals')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'YES BHAI KHAIWAL',
        cta_url: 'https://wa.me/919999999999',
        timings: [{ label: 'GALI', time: '11:25 pm' }],
        rate_list_title: '<b>🤑 Rate list 💸</b>',
        rates: [
          { label: 'जोड़ी रेट 10', value: '960' },
          { label: '   ', value: '' },
          { label: '<script>x</script>हरूफ रेट 100', value: '960' },
        ],
        display_order: 2,
      })
      .expect(201)
    expect(withRateRes.body.data.rate_list_title).toBe('🤑 Rate list 💸')
    expect(withRateRes.body.data.rates).toEqual([
      { label: 'जोड़ी रेट 10', value: '960' },
      { label: 'हरूफ रेट 100', value: '960' },
    ])

    const portalRes = await request(app).get('/api/portal').expect(200)
    const cards = portalRes.body.data.khaiwalCards
    expect(cards).toHaveLength(2)
    expect(cards[0].rates).toEqual([])
    expect(cards[1].rates).toHaveLength(2)
  })

  it('8. holds yesterday late-night hero result until 12:00 PM IST noon then switches to WAIT', () => {
    const galiDoc = {
      _id: new ObjectId(galiId),
      name: 'GALI',
      slug: 'gali',
      result_time: '23:50:00',
      section_type: 'hero_featured',
      show_in_hero: true,
      show_in_banner: false,
      table_section: 'main_table_2',
      display_order: 1,
      is_active: true,
    }
    const yRowOnly = [
      {
        game_id: galiId,
        result_date: '2026-12-29',
        result_number: '42',
        status: 'published',
        // Admin published Dec 29 result late at 12:20 AM IST on Dec 30 (2026-12-29T18:50:00.000Z)
        publish_at: '2026-12-29T18:50:00.000Z',
      },
    ]

    // Boundary checks on IST noon
    expect(isBeforeISTNoon(new Date('2026-12-29T18:50:00.000Z'))).toBe(true) // 00:20 IST
    expect(isBeforeISTNoon(new Date('2026-12-30T06:29:59.000Z'))).toBe(true) // 11:59:59 IST
    expect(isBeforeISTNoon(new Date('2026-12-30T06:30:00.000Z'))).toBe(false) // 12:00:00 IST
    expect(isBeforeISTNoon(new Date('2026-12-30T15:27:00.000Z'))).toBe(false) // 20:57 IST

    // Smart cache TTL caps precisely at 12:00:00 PM IST noon (5s away)
    expect(computeSmartCacheTtlMs([], 30_000, new Date('2026-12-30T06:29:55.000Z'))).toBe(5000)

    // 12:20 AM IST on Dec 30 -> hero shows '42' (holdover), table today stays null / waiting
    const at1220AM = enrichGamesWithDailyResults(
      [galiDoc],
      yRowOnly,
      '2026-12-29',
      '2026-12-30',
      new Date('2026-12-29T18:50:00.000Z')
    )[0]
    expect(at1220AM.yesterday_result).toBe('42')
    expect(at1220AM.today_result).toBeNull()
    expect(at1220AM.hero_result).toBe('42')
    expect(at1220AM.hero_is_holdover).toBe(true)
    expect(at1220AM.is_waiting).toBe(true)

    // 11:59:59 AM IST on Dec 30 -> still held in hero
    const beforeNoon = enrichGamesWithDailyResults(
      [galiDoc],
      yRowOnly,
      '2026-12-29',
      '2026-12-30',
      new Date('2026-12-30T06:29:59.000Z')
    )[0]
    expect(beforeNoon.hero_result).toBe('42')
    expect(beforeNoon.hero_is_holdover).toBe(true)

    // 12:00:00 PM IST on Dec 30 -> hero flips to null (WAIT)
    const atNoon = enrichGamesWithDailyResults(
      [galiDoc],
      yRowOnly,
      '2026-12-29',
      '2026-12-30',
      new Date('2026-12-30T06:30:00.000Z')
    )[0]
    expect(atNoon.hero_result).toBeNull()
    expect(atNoon.hero_is_holdover).toBe(false)

    // If today's result IS published before noon, today immediately takes precedence
    const withToday = enrichGamesWithDailyResults(
      [galiDoc],
      [
        ...yRowOnly,
        {
          game_id: galiId,
          result_date: '2026-12-30',
          result_number: '08',
          status: 'published',
          publish_at: '2026-12-30T01:00:00.000Z',
        },
      ],
      '2026-12-29',
      '2026-12-30',
      new Date('2026-12-30T05:00:00.000Z')
    )[0]
    expect(withToday.hero_result).toBe('08')
    expect(withToday.hero_is_holdover).toBe(false)
  })
})
