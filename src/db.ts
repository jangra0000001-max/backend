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
let indexesReady = false

export async function connectDb(): Promise<Db> {
  if (cachedDb) return cachedDb

  const uri = process.env.MONGODB_URI
  if (!uri) {
    throw new Error('Missing MONGODB_URI environment variable in backend/.env or .env.local')
  }

  cachedClient = new MongoClient(uri, {
    maxPoolSize: 15,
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
        .createIndex({ section_type: 1, display_order: 1, result_time: 1 }),
      cachedDb
        .collection(COLLECTIONS.DAILY_RESULTS)
        .createIndex({ game_id: 1, result_date: 1 }, { unique: true }),
      cachedDb
        .collection(COLLECTIONS.DAILY_RESULTS)
        .createIndex({ result_date: 1, status: 1, publish_at: 1 }),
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
  if (out.cover_image === undefined && out.coverImage !== undefined)
    out.cover_image = out.coverImage
  if (out.published_at === undefined && out.publishedAt !== undefined)
    out.published_at = out.publishedAt
  if (out.seo_title === undefined && out.seoTitle !== undefined) out.seo_title = out.seoTitle
  if (out.seo_description === undefined && out.seoDescription !== undefined)
    out.seo_description = out.seoDescription
  return out as T & { id: string }
}
