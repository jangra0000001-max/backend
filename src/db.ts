import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from 'dotenv'
import { Db, MongoClient } from 'mongodb'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Load backend/.env if present, then root ../.env.local
config({ path: path.resolve(__dirname, '../.env') })
config({ path: path.resolve(__dirname, '../../.env.local') })

export const COLLECTIONS = {
  GAMES: 'games',
  DAILY_RESULTS: 'daily_results',
  KHAIWAL_CARDS: 'khaiwal_cards',
  SITE_CONFIG: 'site_config',
  INFO_BLOCKS: 'info_blocks',
  FAQS: 'faqs',
  BLOGS: 'blogs',
  PAGES: 'pages',
  ADMIN_USERS: 'admin_users',
  AUDIT_LOGS: 'audit_logs',
} as const

let cachedClient: MongoClient | null = null
let cachedDb: Db | null = null
let testDbOverride: Db | null = null
let indexesReady = false

export function setDbForTesting(db: Db | null) {
  testDbOverride = db
}

export async function connectDb(): Promise<Db> {
  if (testDbOverride) return testDbOverride
  if (cachedDb) return cachedDb

  const uri = process.env.MONGODB_URI
  if (!uri) {
    throw new Error('Missing MONGODB_URI environment variable in backend/.env or .env.local')
  }

  cachedClient = new MongoClient(uri, {
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 8000,
  })
  await cachedClient.connect()
  cachedDb = cachedClient.db()

  if (!indexesReady) {
    indexesReady = true
    await Promise.all([
      cachedDb.collection(COLLECTIONS.GAMES).createIndex({ slug: 1 }, { unique: true }),
      cachedDb
        .collection(COLLECTIONS.GAMES)
        .createIndex({ is_active: 1, display_order: 1, result_time: 1 }),
      cachedDb
        .collection(COLLECTIONS.GAMES)
        .createIndex({ section_type: 1, display_order: 1, result_time: 1 }),
      cachedDb
        .collection(COLLECTIONS.DAILY_RESULTS)
        .createIndex({ game_id: 1, result_date: 1 }, { unique: true }),
      cachedDb
        .collection(COLLECTIONS.DAILY_RESULTS)
        .createIndex({ game_id: 1, status: 1, publish_at: 1, result_date: 1 }),
      cachedDb
        .collection(COLLECTIONS.DAILY_RESULTS)
        .createIndex({ result_date: 1, status: 1, publish_at: 1 }),
      cachedDb
        .collection(COLLECTIONS.DAILY_RESULTS)
        .createIndex({ status: 1, publish_at: 1, result_date: 1 }),
      cachedDb.collection(COLLECTIONS.DAILY_RESULTS).createIndex({ updated_at: -1 }),
      cachedDb.collection(COLLECTIONS.KHAIWAL_CARDS).createIndex({ is_active: 1, display_order: 1 }),
      cachedDb.collection(COLLECTIONS.INFO_BLOCKS).createIndex({ is_active: 1, display_order: 1 }),
      cachedDb.collection(COLLECTIONS.FAQS).createIndex({ is_active: 1, display_order: 1 }),
      cachedDb.collection(COLLECTIONS.BLOGS).createIndex({ slug: 1 }, { unique: true }),
      cachedDb.collection(COLLECTIONS.BLOGS).createIndex({ is_published: 1, published_at: -1 }),
      cachedDb.collection(COLLECTIONS.PAGES).createIndex({ slug: 1 }, { unique: true }),
      cachedDb.collection(COLLECTIONS.ADMIN_USERS).createIndex({ username: 1 }, { unique: true }),
      cachedDb.collection(COLLECTIONS.AUDIT_LOGS).createIndex({ created_at: -1 }),
    ]).catch((err) => console.warn('Index creation warning:', err?.message || err))
  }

  return cachedDb
}

export type TableSection = 'main_table_1' | 'main_table_2' | 'none'

export function normalizeGamePlacement(raw: Record<string, any>) {
  const showInHero =
    typeof raw.show_in_hero === 'boolean'
      ? raw.show_in_hero
      : raw.section_type === 'hero_featured'
  const showInBanner =
    typeof raw.show_in_banner === 'boolean'
      ? raw.show_in_banner
      : raw.section_type === 'special_banner'
  const tableSection: TableSection =
    raw.table_section === 'main_table_1' ||
    raw.table_section === 'main_table_2' ||
    raw.table_section === 'none'
      ? raw.table_section
      : raw.section_type === 'main_table_1' || raw.section_type === 'main_table_2'
      ? raw.section_type
      : 'none'
  const derivedSectionType =
    tableSection !== 'none'
      ? tableSection
      : showInBanner
      ? 'special_banner'
      : 'hero_featured'

  return {
    show_in_hero: showInHero,
    show_in_banner: showInBanner,
    table_section: tableSection,
    section_type: derivedSectionType,
  }
}

export interface SerializedGame extends Record<string, any> {
  id: string
  name: string
  slug: string
  result_time: string
  section_type: string
  show_in_hero: boolean
  show_in_banner: boolean
  table_section: TableSection
  display_order: number
  is_active: boolean
}

export function serializeGame(doc: Record<string, any>): SerializedGame {
  const base = serializeDoc(doc)
  return {
    ...base,
    ...normalizeGamePlacement(base),
    is_active: base.is_active !== false,
  } as SerializedGame
}

export function serializeDoc<T extends Record<string, any>>(doc: T): T & { id: string } {
  const { _id, ...rest } = doc
  const out: Record<string, any> = {
    ...rest,
    id: String(_id),
  }
  if (out.is_active === undefined && out.isActive !== undefined) out.is_active = out.isActive
  if (out.is_published === undefined && out.isPublished !== undefined)
    out.is_published = out.isPublished
  if (out.display_order === undefined && out.displayOrder !== undefined)
    out.display_order = out.displayOrder
  if (out.result_time === undefined && out.resultTime !== undefined)
    out.result_time = out.resultTime
  if (out.cover_image === undefined && out.coverImage !== undefined)
    out.cover_image = out.coverImage
  if (out.published_at === undefined && out.publishedAt !== undefined)
    out.published_at = out.publishedAt
  if (out.seo_title === undefined && out.seoTitle !== undefined) out.seo_title = out.seoTitle
  if (out.seo_description === undefined && out.seoDescription !== undefined)
    out.seo_description = out.seoDescription
  return out as T & { id: string }
}
