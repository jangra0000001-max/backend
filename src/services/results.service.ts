import { ObjectId } from 'mongodb'
import { COLLECTIONS, connectDb, serializeDoc, serializeGame } from '../db'
import {
  computeISTPublishAtISO,
  formatTime12h,
  getISTDateISO,
  isValidISODate,
  normalizeTwoDigitNumber,
} from '../utils/ist'
import { invalidatePublicCache } from '../utils/cache'
import { ApiError } from '../utils/ApiError'

function toObjectId(id: string): ObjectId | null {
  try {
    return new ObjectId(id)
  } catch {
    return null
  }
}

export async function getQuickResultsConsole(dateParamInput?: string) {
  const todayIST = getISTDateISO(0)
  const dateParam = dateParamInput || todayIST
  if (!isValidISODate(dateParam)) {
    throw new ApiError(400, 'Invalid date format (YYYY-MM-DD)')
  }

  const [y, m, d] = dateParam.split('-').map(Number)
  const yesterdayDate = new Date(Date.UTC(y, m - 1, d) - 86_400_000).toISOString().slice(0, 10)

  const db = await connectDb()
  const [gamesDocs, resultsDocs] = await Promise.all([
    db.collection(COLLECTIONS.GAMES).find({}).sort({ result_time: 1, display_order: 1 }).toArray(),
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

  return { date: dateParam, yesterdayDate, games }
}

export async function saveQuickResult(input: {
  game_id?: unknown
  result_date?: unknown
  result_number?: unknown
  mode?: unknown
  expected_version?: unknown
}) {
  const gameId = typeof input.game_id === 'string' ? input.game_id.trim() : ''
  const resultDate = typeof input.result_date === 'string' ? input.result_date.trim() : ''
  const mode = input.mode === 'immediate' ? 'immediate' : 'scheduled'
  const normalizedNum = normalizeTwoDigitNumber(input.result_number)
  const hasExpectedVersion =
    input.expected_version !== undefined &&
    input.expected_version !== null &&
    Number.isInteger(Number(input.expected_version))
  const expectedVersion = hasExpectedVersion ? Number(input.expected_version) : null

  if (!gameId) throw new ApiError(400, 'game_id is required')
  if (!isValidISODate(resultDate))
    throw new ApiError(400, 'Valid YYYY-MM-DD result_date is required')
  if (!normalizedNum) throw new ApiError(400, 'Result number must be a 2-digit number (00–99)')

  const oid = toObjectId(gameId)
  if (!oid) throw new ApiError(400, 'Invalid game_id')

  const db = await connectDb()
  const game = await db.collection(COLLECTIONS.GAMES).findOne({ _id: oid })
  if (!game) throw new ApiError(404, 'Game not found')

  const publishAt =
    mode === 'immediate'
      ? new Date().toISOString()
      : computeISTPublishAtISO(resultDate, game.result_time)

  const nowISO = new Date().toISOString()
  const collection = db.collection(COLLECTIONS.DAILY_RESULTS)

  let saved: any
  if (expectedVersion !== null) {
    if (expectedVersion === 0) {
      const existing = await collection.findOne({ game_id: gameId, result_date: resultDate })
      if (existing && typeof existing.version === 'number' && existing.version > 0) {
        throw new ApiError(
          409,
          `Conflict: ${game.name} was already updated by another admin (current: ${existing.result_number}). Reloading latest data.`,
          { conflict: true, data: serializeDoc(existing) }
        )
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
            const latest = await collection.findOne({ game_id: gameId, result_date: resultDate })
            throw new ApiError(
              409,
              `Conflict: ${game.name} was simultaneously updated by another admin.`,
              { conflict: true, data: latest ? serializeDoc(latest) : null }
            )
          }
          throw err
        }
      } else {
        saved = await collection.findOneAndUpdate(
          { _id: existing._id, $or: [{ version: 0 }, { version: { $exists: false } }] },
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
          throw new ApiError(
            409,
            `Conflict: ${game.name} was modified concurrently. Please review latest value.`,
            { conflict: true, data: latest ? serializeDoc(latest) : null }
          )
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
        throw new ApiError(
          409,
          `Conflict: ${game.name} was updated by another admin (latest: ${latest?.result_number || '--'}).`,
          { conflict: true, data: latest ? serializeDoc(latest) : null }
        )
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

  return {
    game,
    resultDate,
    normalizedNum,
    mode,
    saved: saved ? serializeDoc(saved) : null,
    message:
      mode === 'immediate'
        ? `${game.name} published immediately (${normalizedNum})`
        : `${game.name} scheduled for ${formatTime12h(game.result_time)} IST (${normalizedNum})`,
  }
}
