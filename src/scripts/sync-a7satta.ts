import bcrypt from 'bcryptjs'
import { COLLECTIONS, connectDb } from '../db'
import { computeISTPublishAtISO, getISTDateISO, normalizeTime24h } from '../utils/ist'
import { sanitizeText, toSlug } from '../utils/validation'

interface RefHomeItem {
  gameName: string
  gameResultTime?: string
  yesterday?: number
  today?: number
  createdAt?: string
}

interface RefChartItem {
  gameName: string
  result: number
  resultDate: string // DD-MM-YYYY
}

function extractNextData(html: string): any {
  const match = html.match(
    /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/
  )
  if (!match) throw new Error('Could not find __NEXT_DATA__ in response HTML')
  return JSON.parse(match[1])?.props?.pageProps || {}
}

async function fetchJsonProps(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PortalSync/1.0)' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
  const html = await res.text()
  return extractNextData(html)
}

function parseRefDateToISO(ddmmyyyy: string): string | null {
  const m = String(ddmmyyyy || '')
    .trim()
    .match(/^(\d{2})-(\d{2})-(\d{4})$/)
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}

async function syncA7Satta() {
  const db = await connectDb()
  console.log('Connected to MongoDB! Fetching genuine data from https://a7satta.com/ ...')

  const [homeProps, chartProps] = await Promise.all([
    fetchJsonProps('https://a7satta.com/'),
    fetchJsonProps('https://a7satta.com/chart'),
  ])

  const todayIST = getISTDateISO(0)
  const yesterdayIST = getISTDateISO(-1)
  const currentYear = parseInt(todayIST.slice(0, 4), 10)
  const nowISO = new Date().toISOString()

  // 1. Admin User
  const adminUsername = (process.env.ADMIN_USERNAME || 'admin').toLowerCase()
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123'
  const existingAdmin = await db
    .collection(COLLECTIONS.ADMIN_USERS)
    .findOne({ username: adminUsername })
  if (!existingAdmin) {
    const passwordHash = await bcrypt.hash(adminPassword, 10)
    await db.collection(COLLECTIONS.ADMIN_USERS).insertOne({
      username: adminUsername,
      password_hash: passwordHash,
      role: 'admin',
      is_active: true,
      created_at: nowISO,
    })
    console.log(`Seeded admin user "${adminUsername}"`)
  }

  // 2. Site Config
  const notifications: any[] = Array.isArray(homeProps.notifications) ? homeProps.notifications : []
  const whatsappNotif = notifications.find((n) =>
    String(n.title || '')
      .toLowerCase()
      .includes('whatsapp')
  )
  const whatsappUrlMatch = String(whatsappNotif?.content || '').match(
    /https:\/\/www\.whatsapp\.com\/channel\/[^\s"']+/
  )

  await db.collection(COLLECTIONS.SITE_CONFIG).updateOne(
    { _id: 'main' as any },
    {
      $setOnInsert: {
        site_title: 'A7SATTA OFFICIAL',
        site_logo_text: 'A7SATTA',
        marquee_text:
          'A7satta is an information portal which keep satta king players updated by providing real-time satta king results for gali satta king, faridabad satta and ghaziabad satta.',
        hero_top_hindi_tagline: 'हा भाई यही आती हे सबसे पहले खबर रूको और देखो',
        whatsapp_promo_text:
          '"NOW WHATSAPP PLAYERS CAN ALSO JOIN OUR WHATSAPP CHANNEL TO GET RESULTS QUICKLY AND RECEIVE SUPERFAST RESULTS."',
        highlight_notice_1: 'SHRI GANESH SATTA KING RESULT IS UPDATED EVERYDAY AT 4:40 PM.',
        highlight_notice_1_url: '/record/shri-ganesh',
        highlight_notice_2: 'SADAR BAZAR SATTA KING 2026 CHART IS AVAILABLE ON OUR PORTAL.',
        highlight_notice_2_url: '/record/sadar-bazar',
        contact_greeting: '🙏🏿 नमस्कार साथियो 🙏🏿',
        contact_description: 'अपनी गेम का रिजल्ट हमारी वेब साइट पर लगवाने के लिए संपर्क करें।',
        contact_person_name: 'ARUN BHAI',
        contact_warning_note: 'NOTE:- इस नंबर पर लीक गेम नहीं मिलता गेम लेने वाले भाई कॉल या मैसेज न करें।',
        contact_whatsapp_url: 'https://wa.me/919999999999',
        contact_telegram_url: 'https://t.me/',
        footer_copyright: '© 2026 A7 Satta All Rights Reserved',
        footer_disclaimer:
          '!! DISCLAIMER - A7 Satta is a non-commercial informational website. Please view this site at your own risk, All The Information Shown On Website Is Sponsored And We Warn You That Matka/Satta May Be Banned Or Illegal In Your Country. We Are Not Responsible For Any Issues Or Scam. We Respect All Country Rules/Laws. If You Not Agree With Our Site Disclaimer Please Quit Our Site Right Now. Thank You.',
        seo_title: 'A7 SATTA KING | LIVE RESULTS & RECORD CHART 2026',
        seo_description:
          'Fastest live daily number results and complete monthly & yearly historical record charts.',
        seo_keywords: 'satta king, satta result, disawer, gali, faridabad, ghaziabad, record chart',
      },
      $set: {
        default_chart_year: currentYear,
        whatsapp_channel_url:
          whatsappUrlMatch?.[0] || 'https://www.whatsapp.com/channel/0029VafVyGV1SWsynynlOO0W',
        updated_at: nowISO,
      },
    },
    { upsert: true }
  )

  // 3. Upsert all 34 Games cleanly
  const table1List: RefHomeItem[] = homeProps.results?.table1 || []
  const table2List: RefHomeItem[] = homeProps.results?.table2 || []
  const primaryList: RefHomeItem[] = homeProps.primary || []
  const chartDirectory: { gameName: string; slug: string }[] = chartProps.data || []

  const gameOps: any[] = []
  const seenSlugs = new Set<string>()

  const pushGame = (
    name: string,
    slug: string,
    resultTime: string,
    sectionType: 'hero_featured' | 'special_banner' | 'main_table_1' | 'main_table_2',
    displayOrder: number
  ) => {
    seenSlugs.add(slug)
    const showInHero = sectionType === 'hero_featured'
    const showInBanner = sectionType === 'special_banner'
    const tableSection =
      sectionType === 'main_table_1' || sectionType === 'main_table_2'
        ? sectionType
        : slug === 'mohali-7'
          ? 'main_table_2'
          : 'none'

    gameOps.push({
      updateOne: {
        filter: { slug },
        update: {
          $set: {
            name: sanitizeText(name).toUpperCase(),
            slug,
            result_time: normalizeTime24h(resultTime) || '18:00:00',
            updated_at: nowISO,
          },
          $setOnInsert: {
            section_type: sectionType,
            show_in_hero: showInHero,
            show_in_banner: showInBanner,
            table_section: tableSection,
            display_order: displayOrder,
            is_active: true,
            created_at: nowISO,
          },
        },
        upsert: true,
      },
    })
  }

  primaryList.forEach((item, idx) =>
    pushGame(
      item.gameName,
      toSlug(item.gameName),
      item.createdAt || '05:15',
      'special_banner',
      idx + 1
    )
  )
  table1List.forEach((item, idx) =>
    pushGame(
      item.gameName,
      toSlug(item.gameName),
      item.gameResultTime || '18:00',
      'main_table_1',
      idx + 1
    )
  )
  table2List.forEach((item, idx) => {
    const slug = toSlug(item.gameName)
    const isHero = slug === 'mohali-7'
    pushGame(
      item.gameName,
      slug,
      item.gameResultTime || '15:00',
      isHero ? 'hero_featured' : 'main_table_2',
      isHero ? 1 : idx + 1
    )
  })
  chartDirectory.forEach((entry, idx) => {
    const slug = toSlug(entry.slug || entry.gameName)
    if (!seenSlugs.has(slug)) {
      pushGame(entry.gameName, slug, '20:00', 'main_table_2', 100 + idx)
    }
  })

  if (gameOps.length > 0) {
    await db.collection(COLLECTIONS.GAMES).bulkWrite(gameOps, { ordered: false })
  }

  const dbGames = (await db.collection(COLLECTIONS.GAMES).find({}).toArray()) as any[]
  const gameBySlug = new Map<string, any>(dbGames.map((g) => [g.slug, { ...g, id: String(g._id) }]))
  console.log(`Synced ${dbGames.length} games. Fetching full ${currentYear} historical charts...`)

  // 4. Fetch full historical chart per game slug (in batches of 6)
  const resultOpsMap = new Map<string, any>()
  const slugs = Array.from(gameBySlug.keys())

  for (let i = 0; i < slugs.length; i += 6) {
    const batch = slugs.slice(i, i + 6)
    await Promise.all(
      batch.map(async (slug) => {
        const game = gameBySlug.get(slug)
        if (!game) return
        try {
          const chartData = await fetchJsonProps(`https://a7satta.com/${encodeURIComponent(slug)}`)
          const rows: RefChartItem[] = Array.isArray(chartData.data) ? chartData.data : []
          for (const row of rows) {
            const isoDate = parseRefDateToISO(row.resultDate)
            if (!isoDate) continue
            const num = Number(row.result)
            if (!Number.isInteger(num) || num < 0 || num > 99) continue
            const padded = String(num).padStart(2, '0')
            const publishAt = computeISTPublishAtISO(isoDate, game.result_time)
            resultOpsMap.set(`${game.id}:${isoDate}`, {
              updateOne: {
                filter: { game_id: game.id, result_date: isoDate },
                update: {
                  $set: {
                    game_id: game.id,
                    result_date: isoDate,
                    result_number: padded,
                    publish_at: publishAt,
                    status: 'published',
                    updated_at: nowISO,
                  },
                  $setOnInsert: { created_at: nowISO },
                },
                upsert: true,
              },
            })
          }
        } catch (err: any) {
          console.warn(`Skipped chart fetch for ${slug}: ${err?.message || err}`)
        }
      })
    )
  }

  // 5. Overlay homepage yesterday / today numbers (omitting -1 waiting entries)
  const allHomeItems: RefHomeItem[] = [...primaryList, ...table1List, ...table2List]
  for (const item of allHomeItems) {
    const slug = toSlug(item.gameName)
    const game = gameBySlug.get(slug)
    if (!game) continue

    if (typeof item.yesterday === 'number' && item.yesterday >= 0 && item.yesterday <= 99) {
      resultOpsMap.set(`${game.id}:${yesterdayIST}`, {
        updateOne: {
          filter: { game_id: game.id, result_date: yesterdayIST },
          update: {
            $set: {
              game_id: game.id,
              result_date: yesterdayIST,
              result_number: String(item.yesterday).padStart(2, '0'),
              publish_at: computeISTPublishAtISO(yesterdayIST, game.result_time),
              status: 'published',
              updated_at: nowISO,
            },
            $setOnInsert: { created_at: nowISO },
          },
          upsert: true,
        },
      })
    }

    if (typeof item.today === 'number' && item.today >= 0 && item.today <= 99) {
      resultOpsMap.set(`${game.id}:${todayIST}`, {
        updateOne: {
          filter: { game_id: game.id, result_date: todayIST },
          update: {
            $set: {
              game_id: game.id,
              result_date: todayIST,
              result_number: String(item.today).padStart(2, '0'),
              publish_at: computeISTPublishAtISO(todayIST, game.result_time),
              status: 'published',
              updated_at: nowISO,
            },
            $setOnInsert: { created_at: nowISO },
          },
          upsert: true,
        },
      })
    }
  }

  const allResultOps = Array.from(resultOpsMap.values())
  for (let i = 0; i < allResultOps.length; i += 500) {
    await db
      .collection(COLLECTIONS.DAILY_RESULTS)
      .bulkWrite(allResultOps.slice(i, i + 500), { ordered: false })
  }
  console.log(`Synced ${allResultOps.length} genuine daily_results into MongoDB!`)

  // 6. Seed Khaiwal cards if empty
  if ((await db.collection(COLLECTIONS.KHAIWAL_CARDS).countDocuments({})) === 0) {
    const defaultTimings = [
      { label: 'सदर बाजार', time: '1:20 Pm' },
      { label: 'ग्वालियर', time: '2:20 Pm' },
      { label: 'दिल्ली बाजार', time: '2:50 Pm' },
      { label: 'दिल्ली मटका', time: '3:20 Pm' },
      { label: 'श्री गणेश', time: '4:20 Pm' },
      { label: 'आगरा', time: '5:20 Pm' },
      { label: 'फरीदाबाद', time: '5:50 Pm' },
      { label: 'अलवर', time: '7:20 Pm' },
      { label: 'गाज़ियाबाद', time: '9:30 Pm' },
      { label: 'द्वारका', time: '10:35 Pm' },
      { label: 'गली', time: '11:30 Pm' },
      { label: 'दिसावर', time: '1:30 Am' },
    ]
    await db.collection(COLLECTIONS.KHAIWAL_CARDS).insertMany([
      {
        header_tag: '--सीधे सट्टा कंपनी का No 1 खाईवाल--',
        name: 'RAMAN BHAI KHAIWAL',
        crown_count: 2,
        timings: defaultTimings,
        cta_label: 'Game play करने के लिये नीचे लिंक पर क्लिक करे',
        cta_url: 'https://wa.me/+919468104034',
        display_order: 1,
        is_active: true,
        created_at: nowISO,
      },
      {
        header_tag: '--सीधे सट्टा कंपनी का No 1 खाईवाल--',
        name: 'MAX BHAI KHAIWAL',
        crown_count: 2,
        timings: defaultTimings,
        cta_label: 'Game play करने के लिये नीचे लिंक पर क्लिक करे',
        cta_url: 'https://wa.me/+919053079107',
        display_order: 2,
        is_active: true,
        created_at: nowISO,
      },
      {
        header_tag: '--सीधे सट्टा कंपनी का No 1 खाईवाल--',
        name: 'GABBAR BHAI KHAIWAL',
        crown_count: 2,
        timings: defaultTimings,
        cta_label: 'Game play करने के लिये नीचे लिंक पर क्लिक करे',
        cta_url: 'https://wa.me/+919999999993',
        display_order: 3,
        is_active: true,
        created_at: nowISO,
      },
    ])
  }

  // 7. Seed blogs, info_blocks, faqs if empty
  const refBlogs: any[] = Array.isArray(homeProps.blogs) ? homeProps.blogs : []
  if ((await db.collection(COLLECTIONS.BLOGS).countDocuments({})) === 0) {
    const blogSeed =
      refBlogs.length > 0
        ? refBlogs.slice(0, 6).map((b: any) => ({
            title: sanitizeText(b.title || b.heading || 'Article'),
            slug: toSlug(b.slug || b.title || b.heading || 'article'),
            excerpt: sanitizeText(b.metaDescription || b.shortDescription || ''),
            content: String(b.content || b.description || '<p>Informational archive article.</p>'),
            cover_image: b.image || '/blog-charts.svg',
            tags: Array.isArray(b.tags) ? b.tags : ['sattaking'],
            author: 'Editorial Team',
            is_published: true,
            published_at: b.createdAt || nowISO,
            created_at: nowISO,
          }))
        : [
            {
              title: 'WHY IS THE DELHI BAZAR SATTA KING SO POPULAR ?',
              slug: 'why-is-the-delhi-bazar-satta-king-so-popular',
              excerpt:
                'An informational overview of Delhi Bazar daily schedule, archival record charts, and how historical numbers are tracked.',
              content:
                '<p>Delhi Bazar is one of the most closely followed daily result categories due to its consistent afternoon IST publication schedule and complete multi-year historical chart archive.</p>',
              cover_image: '/blog-charts.svg',
              tags: ['delhibazarsattaking', 'delhibazarsatta', 'sattaking'],
              author: 'Editorial Team',
              is_published: true,
              published_at: nowISO,
              created_at: nowISO,
            },
            {
              title: 'WHAT IS SHRI GANESH SATTA KING ?',
              slug: 'what-is-shri-ganesh-satta-king',
              excerpt:
                'Complete timetable details and historical record structure for the daily 4:40 PM IST Shri Ganesh result.',
              content:
                '<p>Shri Ganesh updates daily at 4:40 PM IST. Our portal maintains complete date-wise records from day 01 to 31 across every month.</p>',
              cover_image: '/blog-schedule.svg',
              tags: ['shriganeshsattaking', 'playbajar', 'sattaking'],
              author: 'Editorial Team',
              is_published: true,
              published_at: nowISO,
              created_at: nowISO,
            },
          ]
    await db.collection(COLLECTIONS.BLOGS).insertMany(blogSeed)
  }

  if ((await db.collection(COLLECTIONS.INFO_BLOCKS).countDocuments({})) === 0) {
    await db.collection(COLLECTIONS.INFO_BLOCKS).insertMany([
      {
        title: 'What is A7SATTA ?',
        content:
          'A7satta official is an informational web platform dedicated to publishing timely daily number results and maintaining comprehensive monthly and yearly historical record charts for easy reference.',
        display_order: 1,
        is_active: true,
      },
      {
        title: 'How to read Monthly & Yearly Record Charts?',
        content:
          'Each row represents a calendar date (01 to 31) and each column corresponds to a category. Leading zeros such as 00, 01, and 09 are always preserved to ensure exact archival accuracy.',
        display_order: 2,
        is_active: true,
      },
    ])
  }

  if ((await db.collection(COLLECTIONS.FAQS).countDocuments({})) === 0) {
    await db.collection(COLLECTIONS.FAQS).insertMany([
      {
        question: 'What time Shri Ganesh result announces everyday?',
        answer: 'Shri Ganesh daily result updates at 4:40 PM IST every day.',
        display_order: 1,
        is_active: true,
      },
      {
        question: 'What time Disawer result updates?',
        answer:
          'Disawer result updates daily at 5:15 AM IST and is displayed in the yellow banner.',
        display_order: 2,
        is_active: true,
      },
    ])
  }

  console.log('MongoDB genuine sync completed successfully!')
  process.exit(0)
}

syncA7Satta().catch((err) => {
  console.error('MongoDB sync failed:', err)
  process.exit(1)
})
