import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { ObjectId } from 'mongodb'
import jwt from 'jsonwebtoken'
import app from '../src/server'
import { COLLECTIONS, setDbForTesting } from '../src/db'
import {
  computeISTPublishAtISO,
  computeSmartCacheTtlMs,
  getISTDateISO,
  isResultPubliclyVisible,
  normalizeTwoDigitNumber,
} from '../src/utils/ist'
import { invalidatePublicCache } from '../src/utils/cache'
import { clearRateLimitBuckets, getJwtSecret } from '../src/middleware/auth'

/**
 * Lightweight in-memory MongoDB-compatible fake Db for fast, deterministic
 * end-to-end HTTP integration testing of Express routes without external network I/O.
 */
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
    if (update.$set) {
      Object.assign(doc, update.$set)
    }
    if (isInsert && update.$setOnInsert) {
      Object.assign(doc, update.$setOnInsert)
    }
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
              const raw = String(d[String(field).slice(1)] || '')
              out[k] = raw.slice(start, start + len)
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
    const record = { ...doc, _id }
    this.docs.push(record)
    return { insertedId: _id }
  }

  async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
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
      if (op.deleteOne) {
        await this.deleteOne(op.deleteOne.filter)
      } else if (op.updateOne) {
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
    if (!this.map.has(name)) {
      this.map.set(name, new InMemoryCollection())
    }
    return this.map.get(name)!
  }

  reset() {
    this.map.clear()
  }
}

const fakeDb = new InMemoryDb()
let server: Server
let baseUrl = ''
let adminToken = ''
let viewerToken = ''
let disawerId = ''
let galiId = ''

before(async () => {
  setDbForTesting(fakeDb as any)
  adminToken = jwt.sign(
    { userId: 'admin-1', username: 'admin', role: 'admin' },
    getJwtSecret(),
    { expiresIn: '1h' }
  )
  viewerToken = jwt.sign(
    { userId: 'viewer-1', username: 'viewer', role: 'viewer' },
    getJwtSecret(),
    { expiresIn: '1h' }
  )
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })
})

after(async () => {
  setDbForTesting(null)
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(async () => {
  fakeDb.reset()
  invalidatePublicCache({ configChanged: true })
  clearRateLimitBuckets()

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
    show_in_banner: true, // Intentionally also banner to verify zero duplicate monthly columns
    table_section: 'main_table_2',
    display_order: 2,
    is_active: true,
  })
})

test('1. IST midnight rollover boundaries (11:59 PM -> 12:00 AM -> 1:30 AM -> 5:15 AM)', () => {
  // 2026-12-08 23:59:59 IST == 2026-12-08 18:29:59 UTC
  const beforeMidnight = new Date('2026-12-08T18:29:59.000Z')
  assert.equal(getISTDateISO(0, beforeMidnight), '2026-12-08')
  assert.equal(getISTDateISO(-1, beforeMidnight), '2026-12-07')

  // 2026-12-09 00:00:00 IST == 2026-12-08 18:30:00 UTC
  const exactMidnight = new Date('2026-12-08T18:30:00.000Z')
  assert.equal(getISTDateISO(0, exactMidnight), '2026-12-09')
  assert.equal(getISTDateISO(-1, exactMidnight), '2026-12-08')

  // 2026-12-09 01:30:00 IST == 2026-12-08 20:00:00 UTC (after midnight IST, still previous UTC day!)
  const earlyMorning130 = new Date('2026-12-08T20:00:00.000Z')
  assert.equal(getISTDateISO(0, earlyMorning130), '2026-12-09')
  assert.equal(computeISTPublishAtISO('2026-12-09', '01:30:00'), '2026-12-08T20:00:00.000Z')

  // Disawer 05:15:00 IST on 2026-12-09 == 2026-12-08 23:45:00 UTC
  const disawerPublishISO = computeISTPublishAtISO('2026-12-09', '05:15:00')
  assert.equal(disawerPublishISO, '2026-12-08T23:45:00.000Z')

  // 1 second before reveal -> WAIT (hidden)
  assert.equal(
    isResultPubliclyVisible(
      { status: 'published', result_number: '04', publish_at: disawerPublishISO },
      new Date('2026-12-08T23:44:59.000Z')
    ),
    false
  )
  // Exact reveal timestamp -> PUBLISHED
  assert.equal(
    isResultPubliclyVisible(
      { status: 'published', result_number: '04', publish_at: disawerPublishISO },
      new Date('2026-12-08T23:45:00.000Z')
    ),
    true
  )
  // Missing publish_at must fail closed (never leak!)
  assert.equal(
    isResultPubliclyVisible({ status: 'published', result_number: '04' }, new Date()),
    false
  )

  // Smart cache TTL caps precisely at upcoming scheduled reveal (5s away)
  const ttl = computeSmartCacheTtlMs(
    [{ status: 'published', publish_at: '2026-12-08T23:45:00.000Z' }],
    30_000,
    new Date('2026-12-08T23:44:55.000Z')
  )
  assert.equal(ttl, 5000)
})

test('2. Admin publish immediately updates /api/portal, /api/portal/live (with ETag invalidation), and /api/charts/monthly', async () => {
  const todayIST = getISTDateISO(0)
  const yesterdayIST = getISTDateISO(-1)
  const year = Number(todayIST.slice(0, 4))
  const month = Number(todayIST.slice(5, 7))

  // Seed yesterday's result
  await fakeDb.collection(COLLECTIONS.DAILY_RESULTS).insertOne({
    game_id: disawerId,
    result_date: yesterdayIST,
    result_number: '07',
    status: 'published',
    publish_at: new Date(Date.now() - 86_400_000).toISOString(),
    version: 1,
  })

  // Initial public poll -> Disawer today is WAIT, yesterday is '07'
  const live1 = await fetch(`${baseUrl}/api/portal/live`)
  assert.equal(live1.status, 200)
  const etag1 = live1.headers.get('etag')
  assert.ok(etag1)
  const body1 = await live1.json()
  const disawerBefore = body1.data.allGames.find((g: any) => g.slug === 'disawer')
  assert.equal(disawerBefore.yesterday_result, '07')
  assert.equal(disawerBefore.today_result, null)
  assert.equal(disawerBefore.is_waiting, true)

  // Second poll with matching ETag returns fast 304 Not Modified
  const live304 = await fetch(`${baseUrl}/api/portal/live`, {
    headers: { 'If-None-Match': etag1! },
  })
  assert.equal(live304.status, 304)

  // Admin publishes '04' immediately
  const pubRes = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      game_id: disawerId,
      result_date: todayIST,
      result_number: '04',
      mode: 'immediate',
      expected_version: 0,
    }),
  })
  assert.equal(pubRes.status, 200)
  const pubJson = await pubRes.json()
  assert.equal(pubJson.data.result_number, '04')
  assert.equal(pubJson.data.version, 1)

  // Instant cache purge -> old ETag now returns 200 with updated '04' immediately
  const live2 = await fetch(`${baseUrl}/api/portal/live`, {
    headers: { 'If-None-Match': etag1! },
  })
  assert.equal(live2.status, 200)
  const body2 = await live2.json()
  const disawerAfter = body2.data.allGames.find((g: any) => g.slug === 'disawer')
  assert.equal(disawerAfter.today_result, '04')
  assert.equal(disawerAfter.yesterday_result, '07')
  assert.equal(disawerAfter.is_waiting, false)

  // Full /api/portal & monthly chart reflect '04' simultaneously
  const [portalRes, monthlyRes] = await Promise.all([
    fetch(`${baseUrl}/api/portal`),
    fetch(`${baseUrl}/api/charts/monthly?month=${month}&year=${year}`),
  ])
  const portalJson = await portalRes.json()
  const monthlyJson = await monthlyRes.json()

  assert.equal(portalJson.data.heroFeatured[0].today_result, '04')
  const todayRow = monthlyJson.data.rows.find((r: any) => r.isoDate === todayIST)
  assert.ok(todayRow)
  assert.equal(todayRow.values[disawerId], '04')
  assert.equal(todayRow.values[galiId], '-')

  // Verify GALI (banner + main_table_2) is NOT duplicated across table1Games and table2Games
  const t1Ids = monthlyJson.data.table1Games.map((g: any) => g.id)
  const t2Ids = monthlyJson.data.table2Games.map((g: any) => g.id)
  assert.equal(t1Ids.includes(galiId), false)
  assert.equal(t2Ids.includes(galiId), true)
})

test('3. Leading-zero preservation ("00"–"09") and strict invalid input rejection', async () => {
  for (let i = 0; i <= 9; i++) {
    const expected = `0${i}`
    assert.equal(normalizeTwoDigitNumber(expected), expected)
    assert.equal(normalizeTwoDigitNumber(String(i)), expected)
    assert.equal(normalizeTwoDigitNumber(i), expected)
  }
  assert.equal(normalizeTwoDigitNumber(NaN), null)
  assert.equal(normalizeTwoDigitNumber(null), null)
  assert.equal(normalizeTwoDigitNumber(undefined), null)
  assert.equal(normalizeTwoDigitNumber(true), null)
  assert.equal(normalizeTwoDigitNumber({}), null)
  assert.equal(normalizeTwoDigitNumber(5.5), null)
  assert.equal(normalizeTwoDigitNumber('-5'), null)
  assert.equal(normalizeTwoDigitNumber('100'), null)
  assert.equal(normalizeTwoDigitNumber('005'), null)

  // HTTP verification: saving "00" preserves string "00", not integer 0 or null
  const todayIST = getISTDateISO(0)
  const res00 = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      game_id: disawerId,
      result_date: todayIST,
      result_number: '00',
      mode: 'immediate',
    }),
  })
  assert.equal(res00.status, 200)
  const json00 = await res00.json()
  assert.strictEqual(json00.data.result_number, '00')

  // Reject invalid result number via HTTP
  const resBad = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      game_id: disawerId,
      result_date: todayIST,
      result_number: '105',
      mode: 'immediate',
    }),
  })
  assert.equal(resBad.status, 400)
})

test('4. Historical chart filtering: leap year, empty dates, future month, and invalid calendar date rejection', async () => {
  // Seed leap day 2024-02-29
  await fakeDb.collection(COLLECTIONS.DAILY_RESULTS).insertOne({
    game_id: disawerId,
    result_date: '2024-02-29',
    result_number: '09',
    status: 'published',
    publish_at: computeISTPublishAtISO('2024-02-29', '05:15:00'),
    version: 1,
  })

  // Leap year Feb 2024 has 29 rows and day 29 = '09', other days = '-'
  const leapRes = await fetch(`${baseUrl}/api/charts/monthly?month=2&year=2024`)
  assert.equal(leapRes.status, 200)
  const leapJson = await leapRes.json()
  assert.equal(leapJson.data.rows.length, 29)
  assert.equal(leapJson.data.rows[28].values[disawerId], '09')
  assert.equal(leapJson.data.rows[0].values[disawerId], '-')

  // Yearly chart grid for 2024 has 31 rows x 13 cols (day + 12 months), Feb 29 at [28][2] = '09'
  const yearRes = await fetch(`${baseUrl}/api/yearchart/disawer/2024`)
  assert.equal(yearRes.status, 200)
  const yearJson = await yearRes.json()
  assert.equal(yearJson.data.chartData.length, 31)
  assert.equal(yearJson.data.chartData[28][2], '09')
  assert.equal(yearJson.data.chartData[29][2], '-') // Feb 30 always '-'

  // Future month returns clean 0 rows without error
  const futureRes = await fetch(`${baseUrl}/api/charts/monthly?month=12&year=2099`)
  assert.equal(futureRes.status, 200)
  const futureJson = await futureRes.json()
  assert.equal(futureJson.data.rows.length, 0)

  // Bulk chart rejects invalid calendar date (2026-02-29 non-leap year)
  const badBulkRes = await fetch(`${baseUrl}/api/admin/bulk-chart`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      game_id: disawerId,
      entries: [{ result_date: '2026-02-29', result_number: '12' }],
    }),
  })
  assert.equal(badBulkRes.status, 400)
})

test('5. Security & concurrency: 401/403 rejection, NoSQL injection block, and 409 optimistic lock conflict', async () => {
  const todayIST = getISTDateISO(0)

  // 401 when missing Authorization header
  const unauthRes = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ game_id: disawerId, result_date: todayIST, result_number: '11' }),
  })
  assert.equal(unauthRes.status, 401)

  // 403 when authenticated as non-admin role
  const forbiddenRes = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${viewerToken}`,
    },
    body: JSON.stringify({ game_id: disawerId, result_date: todayIST, result_number: '11' }),
  })
  assert.equal(forbiddenRes.status, 403)

  // 400 NoSQL operator injection payload blocked
  const nosqlRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: { $ne: '' }, password: { $gt: '' } }),
  })
  assert.equal(nosqlRes.status, 400)

  // Optimistic concurrency: Admin A saves version 0 -> succeeds (becomes version 1)
  const adminARes = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      game_id: disawerId,
      result_date: todayIST,
      result_number: '22',
      mode: 'immediate',
      expected_version: 0,
    }),
  })
  assert.equal(adminARes.status, 200)

  // Admin B submits stale expected_version: 0 -> rejected with 409 Conflict!
  const adminBRes = await fetch(`${baseUrl}/api/admin/quick-results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      game_id: disawerId,
      result_date: todayIST,
      result_number: '99',
      mode: 'immediate',
      expected_version: 0,
    }),
  })
  assert.equal(adminBRes.status, 409)
  const conflictJson = await adminBRes.json()
  assert.equal(conflictJson.conflict, true)
  assert.equal(conflictJson.data.result_number, '22')
})
