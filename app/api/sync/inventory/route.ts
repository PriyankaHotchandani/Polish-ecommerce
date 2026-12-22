import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/utils/supabase/service'
import { readWorkbookSourceConfig } from '@/utils/sourceWorkbook'
import { translateUniqueMap } from '@/utils/deeplTranslation'
import { getSupabaseUrl } from '@/utils/publicEnv'
import type { Database } from '@/types/database.types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

type StockFeedRow = {
    sku: string
    stan: number
    netto: number | null
    brutto: number | null
}

type InfoFeedRow = {
    sku: string
    ena: string | null
    cn: string | null
    waga: number | null
}

type E24OfferRow = {
    co: string | null
    nazwa: string | null
    opis: string | null
    url_produktu: string | null
    zdjecie_glowne: string | null
    zdjecia_produktu_pozostale: string[]
    sku_nokaut: string | null
    brand: string | null
    category_path: string | null
    quantity: number | null
    netto: number | null
    brutto: number | null
    is_promotional: boolean
}

type NokautOfferRow = {
    co: string | null
    nazwa: string | null
    opis: string | null
    url_produktu: string | null
    zdjecie_glowne: string | null
    zdjecia_produktu_pozostale: string[]
    sku_nokaut: string | null
    brand: string | null
    category_path: string | null
    is_promotional: boolean
}

type LogSyncRunParams = {
    p_status: 'success' | 'failed' | 'skipped_lock'
    p_updated_rows: number
    p_inventory_rows_parsed: number
    p_info_rows_parsed: number
    p_nokaut_rows_parsed?: number
    p_stock_rows_skipped?: number
    p_info_rows_skipped?: number
    p_lock_acquired?: boolean
    p_lock_owner?: string | null
    p_duration_ms?: number
    p_nokaut_fetch_ms?: number
    p_stock_fetch_ms?: number
    p_info_fetch_ms?: number
    p_error_message?: string | null
}

type FeedFetchResult = {
    content: string
    durationMs: number
}

/**
 * Wraps fetchTextWithRetry so one feed's failure can't abort the whole sync.
 *
 * The four supplier feeds were fetched with Promise.all, which fails the
 * entire run the moment any single one rejects -- including the stock/price
 * feeds that have nothing to do with, say, the Nokaut catalogue feed being
 * down or blocked. Since this every-minute sync exists specifically to keep
 * stock and prices current, one unrelated feed being unreachable (a 4xx/5xx
 * from the supplier, a timeout, a network error) should degrade gracefully --
 * an empty result for that feed only -- not take the whole run down with it.
 *
 * Safe to treat as empty: every downstream consumer merges by SKU (the sync
 * RPCs UPDATE ... FROM a merged set, matched by SKU) rather than replacing
 * wholesale, so a feed that came back empty updates nothing for the products
 * it would have covered instead of wiping their existing stock/price/flags.
 */
async function fetchFeedTolerant(label: string, url: string): Promise<FeedFetchResult> {
    try {
        return await fetchTextWithRetry(url)
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[inventory-sync] ${label} feed fetch failed, continuing without it: ${message}`)
        return { content: '', durationMs: 0 }
    }
}

/**
 * Fetches the Nokaut catalogue feed directly, falling back to a cached copy in
 * Supabase Storage when the direct fetch comes back empty.
 *
 * Confirmed by downloading the exact same URL by hand: the supplier returns a
 * real ~15MB+ file to an ordinary browser, but this Worker's own outbound fetch
 * gets 0 bytes back -- a request-origin block on the supplier's side (not a dead
 * feed, not a format change; the downloaded copy parses with this same code
 * without any changes). A GitHub Actions workflow, whose IP ranges this supplier
 * does not block, fetches the feed on a schedule and caches it in the
 * "supplier-feeds" bucket; this is the fallback source when the direct fetch
 * fails. Whichever source answers, the result is handled identically downstream
 * -- this only decides which bytes feed the rest of the full sync.
 */
async function fetchNokautFeed(primaryUrl: string): Promise<FeedFetchResult> {
    const primary = await fetchFeedTolerant('Nokaut', primaryUrl)
    if (primary.content.length > 0) {
        return primary
    }

    const supabaseUrl = getSupabaseUrl()
    if (!supabaseUrl) {
        return primary
    }

    const cacheUrl = `${supabaseUrl}/storage/v1/object/public/supplier-feeds/nokaut-latest.xml`
    const cached = await fetchFeedTolerant('Nokaut (cached fallback)', cacheUrl)

    if (cached.content.length > 0) {
        console.warn('[inventory-sync] Nokaut direct fetch returned empty; used the cached fallback copy instead.')
    }

    return cached
}

type ParseStockResult = {
    rows: StockFeedRow[]
    skippedRows: number
}

type ParseInfoResult = {
    rows: InfoFeedRow[]
    skippedRows: number
}

type ParseE24Result = {
    rows: E24OfferRow[]
    skippedRows: number
}

type CategoryInsert = Database['public']['Tables']['categories']['Insert']
type ProductInsert = Database['public']['Tables']['products']['Insert']

const DEFAULT_NOKAUT_FEED_URL = 'https://sklep757254.shoparena.pl/console/integration/execute/name/Nokaut'
const DEFAULT_STOCK_FEED_URL = 'https://vpn.gwalento.ovh/stany.txt'
const DEFAULT_INFO_FEED_URL = 'https://vpn.gwalento.ovh/b2b/info.txt'
const DEFAULT_E24_FEED_URL = 'https://e24files.com/saly-prajo-prod/offer/product/e0b71484-450a-43f4-ae3d-616e8f182905.xml'
const INVENTORY_LOCK_NAME = 'inventory_sync'
// The full (catalogue) sync uses a SEPARATE lock from the every-2-minute light
// sync. They never need to exclude each other -- full only INSERTS brand-new
// SKUs (absent from the DB) while light only UPDATES existing rows, so they act
// on disjoint rows -- and sharing one lock let the light sync's frequent/long
// lock holds starve the full sync so it never ran. Distinct lock names keep each
// serialized against itself without contending with the other.
const CATALOG_LOCK_NAME = 'catalog_sync'
// The lock TTL is the self-heal window for an orphaned lock: a run that is
// killed (platform timeout / crash) before its finally{} release leaves the
// lock held until it expires. It was 600s while a healthy run is far shorter,
// so a single killed run blocked every cron for up to 10 minutes -- which also
// starved the nightly full sync. Keep it short; the bounded fetch + capped full
// sync below guarantee a healthy run finishes well inside this window.
const INVENTORY_LOCK_TTL_SECONDS = 300
// Bound the fetch phase so a slow/hanging supplier endpoint can't keep a run
// alive long enough to be killed before it releases the lock. Worst case per
// feed is ~(timeout + backoff) * retries, and feeds run in parallel.
const FEED_FETCH_TIMEOUT_MS = 25000
const FEED_FETCH_MAX_RETRIES = 2
// Cap how many brand-new products one full sync translates + inserts. Without a
// DeepL key the translation fallback is one HTTP request per text, and the
// Worker runtime caps outbound subrequests per invocation (~1000), so an
// unbounded full sync over the whole catalogue (~5.5k rows => ~11k translate
// requests) overruns that limit and fails -- which is why new products never
// landed. Remaining new products are picked up on the next full run.
const FULL_SYNC_MAX_NEW_PRODUCTS = Math.max(
    1,
    Number.parseInt(process.env.FULL_SYNC_MAX_NEW_PRODUCTS || '', 10) || 200
)

function ensureEnv(name: string): string {
    const value = process.env[name]
    if (!value || value.trim() === '' || value === 'undefined' || value === 'null') {
        throw new Error(`Missing required environment variable: ${name}`)
    }

    return value
}

async function logSyncRun(
    supabase: ReturnType<typeof createServiceClient>,
    params: LogSyncRunParams
) {
    const payload = {
        status: params.p_status,
        updated_rows: Math.max(0, params.p_updated_rows || 0),
        inventory_rows_parsed: Math.max(0, params.p_inventory_rows_parsed || 0),
        info_rows_parsed: Math.max(0, params.p_info_rows_parsed || 0),
        nokaut_rows_parsed: Math.max(0, params.p_nokaut_rows_parsed || 0),
        stock_rows_skipped: Math.max(0, params.p_stock_rows_skipped || 0),
        info_rows_skipped: Math.max(0, params.p_info_rows_skipped || 0),
        lock_acquired: Boolean(params.p_lock_acquired),
        lock_owner: params.p_lock_owner || null,
        duration_ms: Math.max(0, params.p_duration_ms || 0),
        nokaut_fetch_ms: Math.max(0, params.p_nokaut_fetch_ms || 0),
        stock_fetch_ms: Math.max(0, params.p_stock_fetch_ms || 0),
        info_fetch_ms: Math.max(0, params.p_info_fetch_ms || 0),
        error_message: params.p_error_message || null,
    }

    const { error } = await supabase
        .from('supplier_sync_runs')
        .insert(payload as never)

    if (error) {
        console.error('Failed to insert supplier sync log:', error.message)
    }
}

function normalizeDecimal(value: string): number | null {
    const normalized = value.trim().replace(',', '.')
    if (!normalized) return null

    const parsed = Number.parseFloat(normalized)
    return Number.isFinite(parsed) ? parsed : null
}

function normalizeInteger(value: string): number | null {
    const parsed = Number.parseInt(value.trim(), 10)
    return Number.isFinite(parsed) ? parsed : null
}

function stripBom(value: string): string {
    return value.replace(/^\uFEFF/, '')
}

function normalizeForTranslation(value: string | null): string {
    if (!value) return ''

    return decodeXmlEntities(value)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 3500)
}

function decodeXmlEntities(value: string): string {
    return value
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
}

function slugify(value: string): string {
    return value
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 120)
}

function smallHash(value: string): string {
    let hash = 0
    for (let index = 0; index < value.length; index++) {
        hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0
    }

    return Math.abs(hash).toString(16).slice(0, 6)
}

function isPromotionalFlag(value: string | null | undefined): boolean {
    if (!value) return false
    return /^(1|true|yes|tak|y)$/i.test(value.trim())
}

const PROMOTIONAL_XML_TAGS = [
    'promotional',
    'promo',
    'promotion',
    'is_promotion',
    'is_promotional',
    'on_sale',
    'sale',
    'promocja',
    'promocyjny',
    'wyprzedaz',
    'is_promo',
] as const

function detectPromotionalFromXml(xml: string): boolean {
    for (const tag of PROMOTIONAL_XML_TAGS) {
        const value = extractTagValue(xml, tag) || extractPropertyValue(xml, tag)
        if (isPromotionalFlag(value)) {
            return true
        }
    }

    const oldPriceRaw =
        extractTagValue(xml, 'old_price')
        || extractTagValue(xml, 'price_old')
        || extractTagValue(xml, 'regular_price')
        || extractTagValue(xml, 'price_before')
        || extractPropertyValue(xml, 'old_price')
        || extractPropertyValue(xml, 'regular_price')

    const currentPriceRaw =
        extractTagValue(xml, 'price')
        || extractTagValue(xml, 'brutto')
        || extractTagValue(xml, 'price_gross')
        || extractPropertyValue(xml, 'price')

    if (oldPriceRaw && currentPriceRaw) {
        const oldPrice = normalizeDecimal(String(oldPriceRaw).replace(/[^0-9.,-]/g, ''))
        const currentPrice = normalizeDecimal(String(currentPriceRaw).replace(/[^0-9.,-]/g, ''))
        if (oldPrice !== null && currentPrice !== null && oldPrice > currentPrice) {
            return true
        }
    }

    return false
}

async function updatePromotionalFlagsBySku(
    supabase: ReturnType<typeof createServiceClient>,
    promotionalBySku: Map<string, boolean>
): Promise<number> {
    if (promotionalBySku.size === 0) {
        return 0
    }

    // One RPC rather than one PostgREST UPDATE per SKU. The per-SKU version made
    // as many subrequests as there were products, which exceeds the Cloudflare
    // Workers limit (50 on the free plan, 1,000 on paid) on any real catalogue.
    const payload = Array.from(promotionalBySku.entries()).map(([sku, isPromotional]) => ({
        sku,
        is_promotional: isPromotional,
    }))

    const { data, error } = await supabase.rpc('sync_supplier_promotional_flags', {
        p_flags: payload,
    } as never)

    if (error) {
        throw new Error(`Promotional flag RPC failed: ${error.message}`)
    }

    const rpcRows = (data || []) as Array<{ updated_rows: number }>
    return rpcRows[0]?.updated_rows || 0
}

function extractTagValue(source: string, tagName: string): string | null {
    const regex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i')
    const match = source.match(regex)
    if (!match) return null

    const value = match[1]?.trim()
    return value ? decodeXmlEntities(value) : null
}

function extractTagCdataValue(source: string, tagName: string): string | null {
    const cdataRegex = new RegExp(`<${tagName}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${tagName}>`, 'i')
    const cdataMatch = source.match(cdataRegex)
    if (cdataMatch) {
        const value = cdataMatch[1]?.trim()
        return value || null
    }

    return extractTagValue(source, tagName)
}

function extractPropertyValue(source: string, propertyName: string): string | null {
    const cdataRegex = new RegExp(`<property\\s+name=["']${propertyName}["']>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/property>`, 'i')
    const cdataMatch = source.match(cdataRegex)
    if (cdataMatch) {
        const value = cdataMatch[1]?.trim()
        return value ? decodeXmlEntities(value) : null
    }

    const regex = new RegExp(`<property\\s+name=["']${propertyName}["']>([\\s\\S]*?)<\\/property>`, 'i')
    const match = source.match(regex)
    if (!match) return null

    const value = match[1]?.trim()
    return value ? decodeXmlEntities(value) : null
}

function extractGalleryImages(offerXml: string): string[] {
    const galleryMatch = offerXml.match(/<gallery>([\s\S]*?)<\/gallery>/i)
    if (!galleryMatch) return []

    const gallery = galleryMatch[1]
    if (!gallery) return []

    const images = Array.from(gallery.matchAll(/<image>([\s\S]*?)<\/image>/gi))
        .map((entry) => decodeXmlEntities((entry[1] || '').trim()))
        .filter(Boolean)

    return Array.from(new Set(images))
}

function parseNokautFeed(content: string): NokautOfferRow[] {
    const offers = Array.from(content.matchAll(/<offer>([\s\S]*?)<\/offer>/gi))
    const rows: NokautOfferRow[] = []

    for (const offerMatch of offers) {
        const offerXml = offerMatch[0]
        if (!offerXml) continue

        const co = extractTagValue(offerXml, 'id')
        const nazwa = extractTagValue(offerXml, 'name')
        const opisRaw = extractTagCdataValue(offerXml, 'description')
        const urlProduktu = extractTagValue(offerXml, 'url')
        const zdjecieGlowne = extractTagValue(offerXml, 'image')
        const skuNokaut = extractPropertyValue(offerXml, 'mpn')
        const brand = extractTagValue(offerXml, 'producer')
        const categoryPath = extractTagValue(offerXml, 'category')
        const galleryImages = extractGalleryImages(offerXml)

        rows.push({
            co,
            nazwa,
            opis: opisRaw,
            url_produktu: urlProduktu,
            zdjecie_glowne: zdjecieGlowne,
            zdjecia_produktu_pozostale: galleryImages,
            sku_nokaut: skuNokaut,
            brand,
            category_path: categoryPath,
            is_promotional: detectPromotionalFromXml(offerXml),
        })
    }

    return rows
}

function parseStockFeed(content: string): ParseStockResult {
    const rows: StockFeedRow[] = []
    let skippedRows = 0
    const lines = stripBom(content).split(/\r?\n/)

    for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue

        const parts = line.split('|').map((part) => part.trim())
        if (parts.length < 4) {
            skippedRows += 1
            continue
        }

        if (parts[0].toUpperCase() === 'SKU') continue

        const sku = parts[0]
        const stan = normalizeInteger(parts[1])
        const netto = normalizeDecimal(parts[2])
        const brutto = normalizeDecimal(parts[3])

        if (!sku || stan === null || netto === null || brutto === null) {
            skippedRows += 1
            continue
        }

        rows.push({
            sku,
            stan: Math.max(0, stan),
            netto,
            brutto,
        })
    }

    return {
        rows,
        skippedRows,
    }
}

function parseInfoFeed(content: string): ParseInfoResult {
    const rows: InfoFeedRow[] = []
    let skippedRows = 0
    const lines = stripBom(content).split(/\r?\n/)

    for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue

        const parts = line.split('|').map((part) => part.trim())
        if (parts.length < 4) {
            skippedRows += 1
            continue
        }

        const sku = parts[0]
        if (!sku || sku.toUpperCase() === 'SKU') {
            skippedRows += 1
            continue
        }

        const ena = parts[1] || null
        const cn = parts[2] || null
        const waga = normalizeDecimal(parts[3])

        rows.push({
            sku,
            ena,
            cn,
            waga,
        })
    }

    return {
        rows,
        skippedRows,
    }
}

function parseE24Feed(content: string): ParseE24Result {
    const rows: E24OfferRow[] = []
    let skippedRows = 0
    const offers = Array.from(content.matchAll(/<product>([\s\S]*?)<\/product>/gi))

    for (const match of offers) {
        const productXml = match[1] || ''
        const co = extractTagValue(productXml, 'product_id')
        const nazwa = extractTagValue(productXml, 'name')
        const opisRaw = extractTagCdataValue(productXml, 'description') || extractTagValue(productXml, 'description')
        const sku = extractTagValue(productXml, 'sku')
        const ean = extractTagValue(productXml, 'ean')
        const category = extractTagValue(productXml, 'category_name')
        const brand = extractTagValue(productXml, 'manufacturer_name')
        const imageMain = extractTagValue(productXml, 'image')
        const imageExtras = Array.from(new Set(
            Array.from({ length: 15 }, (_, index) => extractTagValue(productXml, `image_extra_${index + 1}`))
                .filter((url): url is string => Boolean(url))
        ))
        const qtyRaw = extractTagValue(productXml, 'quantity') || null
        const priceNetRaw = extractTagValue(productXml, 'price_net') || extractTagValue(productXml, 'purchase_price') || null
        const priceGrossRaw = extractTagValue(productXml, 'price') || null

        const quantity = qtyRaw ? normalizeInteger(String(qtyRaw).replace(',', '.')) : null

        function parseMoney(raw: string | null): number | null {
            if (!raw) return null
            const cleaned = String(raw).replace(/[^0-9.,-]/g, '').trim()
            return normalizeDecimal(cleaned)
        }

        const netto = parseMoney(priceNetRaw)
        const brutto = parseMoney(priceGrossRaw)

        if (!sku) {
            skippedRows += 1
            continue
        }

        rows.push({
            co,
            nazwa,
            opis: opisRaw,
            url_produktu: null,
            zdjecie_glowne: imageMain,
            zdjecia_produktu_pozostale: imageExtras,
            sku_nokaut: sku,
            brand,
            category_path: category,
            quantity,
            netto,
            brutto,
            is_promotional: detectPromotionalFromXml(productXml),
        })
    }

    return { rows, skippedRows }
}

async function upsertCategories(
    supabase: ReturnType<typeof createServiceClient>,
    categoryPaths: string[],
    categoryTranslations: Map<string, string>
): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    const uniquePaths = Array.from(new Set(categoryPaths.map((path) => path.trim()).filter(Boolean)))

    if (uniquePaths.length === 0) {
        return map
    }

    const upserts = uniquePaths.map((categoryPath) => {
        const parts = categoryPath.split('/').map((part) => part.trim()).filter(Boolean)
        const leafName = parts[parts.length - 1] || categoryPath
        const slugBase = slugify(categoryPath) || slugify(leafName) || 'category'
        const slug = `${slugBase}-${smallHash(categoryPath)}`

        return {
            sourcePath: categoryPath,
            payload: {
                name: leafName,
                slug,
                name_translations: {
                    pl: leafName,
                    en: categoryTranslations.get(leafName) || leafName,
                },
                updated_at: new Date().toISOString(),
            },
        }
    })

    const categoryPayload: CategoryInsert[] = upserts.map((entry) => entry.payload)

    const { data, error } = await supabase
        .from('categories')
        .upsert(categoryPayload as never, { onConflict: 'slug' })
        .select('id, slug')

    if (error) {
        throw new Error(`Category upsert failed: ${error.message}`)
    }

    const typedRows = (data || []) as Array<{ id: string, slug: string }>
    const idBySlug = new Map(typedRows.map((row) => [row.slug, row.id]))

    for (const entry of upserts) {
        const categoryId = idBySlug.get(entry.payload.slug)
        if (categoryId) {
            map.set(entry.sourcePath, categoryId)
        }
    }

    return map
}

async function fetchExistingProductMeta(
    supabase: ReturnType<typeof createServiceClient>,
    skus: string[]
): Promise<Map<string, { slug: string }>> {
    const map = new Map<string, { slug: string }>()
    const uniqueSkus = Array.from(new Set(skus.filter(Boolean)))
    const chunkSize = 250

    for (let index = 0; index < uniqueSkus.length; index += chunkSize) {
        const chunk = uniqueSkus.slice(index, index + chunkSize)
        const { data, error } = await supabase
            .from('products')
            .select('sku, slug')
            .in('sku', chunk)

        if (error) {
            throw new Error(`Failed to load existing product metadata: ${error.message}`)
        }

        const typedRows = (data || []) as Array<{ sku: string, slug: string }>

        for (const row of typedRows) {
            if (row.sku) {
                map.set(row.sku, { slug: row.slug })
            }
        }
    }

    return map
}

function chunkArray<T>(values: T[], chunkSize: number): T[][] {
    const chunks: T[][] = []
    for (let index = 0; index < values.length; index += chunkSize) {
        chunks.push(values.slice(index, index + chunkSize))
    }

    return chunks
}

function isAuthorized(request: NextRequest): boolean {
    const secret = process.env.INVENTORY_SYNC_SECRET || process.env.CRON_SECRET
    if (!secret) {
        return false
    }

    const authHeader = request.headers.get('authorization')
    if (authHeader === `Bearer ${secret}`) {
        return true
    }

    const syncHeader = request.headers.get('x-sync-secret')
    if (syncHeader === secret) {
        return true
    }

    return false
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchTextWithRetry(url: string): Promise<FeedFetchResult> {
    let lastError: Error | null = null

    for (let attempt = 1; attempt <= FEED_FETCH_MAX_RETRIES; attempt++) {
        const startedAt = Date.now()
        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), FEED_FETCH_TIMEOUT_MS)

        try {
            const response = await fetch(url, {
                headers: {
                    'Accept': 'text/plain,text/*,*/*',
                    'User-Agent': 'Polish-ecommerce-inventory-sync/1.0',
                },
                cache: 'no-store',
                signal: controller.signal,
            })

            if (!response.ok) {
                const isRetriable = response.status === 429 || response.status >= 500
                if (!isRetriable || attempt === FEED_FETCH_MAX_RETRIES) {
                    throw new Error(`Feed request failed (${response.status}) for ${url}`)
                }

                await sleep(250 * attempt + Math.floor(Math.random() * 250))
                continue
            }

            const content = await response.text()
            return {
                content,
                durationMs: Date.now() - startedAt,
            }
        } catch (error) {
            lastError = error instanceof Error ? error : new Error('Feed request failed')

            if (attempt === FEED_FETCH_MAX_RETRIES) {
                break
            }

            await sleep(250 * attempt + Math.floor(Math.random() * 250))
        } finally {
            clearTimeout(timeoutId)
        }
    }

    throw lastError || new Error(`Failed to fetch ${url}`)
}

async function acquireSyncLock(
    supabase: ReturnType<typeof createServiceClient>,
    lockOwner: string,
    lockName: string = INVENTORY_LOCK_NAME
): Promise<boolean> {
    const { data, error } = await supabase.rpc('acquire_inventory_sync_lock', {
        p_lock_name: lockName,
        p_lock_owner: lockOwner,
        p_ttl_seconds: INVENTORY_LOCK_TTL_SECONDS,
    } as never)

    if (error) {
        throw new Error(`Failed to acquire inventory sync lock: ${error.message}`)
    }

    return Boolean(data)
}

async function releaseSyncLock(
    supabase: ReturnType<typeof createServiceClient>,
    lockOwner: string,
    lockName: string = INVENTORY_LOCK_NAME
): Promise<void> {
    const { error } = await supabase.rpc('release_inventory_sync_lock', {
        p_lock_name: lockName,
        p_lock_owner: lockOwner,
    } as never)

    if (error) {
        console.error('Failed to release inventory sync lock:', error.message)
    }
}

async function runSync(request: NextRequest) {
    const runStartedAt = Date.now()
    const lockOwner = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`

    if (!isAuthorized(request)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    ensureEnv('NEXT_PUBLIC_SUPABASE_URL')
    ensureEnv('SUPABASE_SERVICE_ROLE_KEY')

    const sourceConfig = await readWorkbookSourceConfig()
    const stockFeedUrl = process.env.SUPPLIER_STOCK_FEED_URL || sourceConfig.sourceUrls.stock || DEFAULT_STOCK_FEED_URL
    const infoFeedUrl = process.env.SUPPLIER_INFO_FEED_URL || sourceConfig.sourceUrls.info || DEFAULT_INFO_FEED_URL
    const nokautFeedUrl = process.env.SUPPLIER_NOKAUT_FEED_URL || sourceConfig.sourceUrls.nokaut || DEFAULT_NOKAUT_FEED_URL
    const e24FeedUrl = process.env.SUPPLIER_E24_FEED_URL || DEFAULT_E24_FEED_URL
    const requestedMode = (request.nextUrl.searchParams.get('mode') || 'inventory').toLowerCase()
    const isFullSync = requestedMode === 'full'
    const skipTranslation = request.nextUrl.searchParams.get('skipTranslation') === 'true'

    const supabase = createServiceClient()

    let stockRows: StockFeedRow[] = []
    let infoRows: InfoFeedRow[] = []
    let nokautRows: NokautOfferRow[] = []
    let e24Rows: E24OfferRow[] = []
    let stockRowsSkipped = 0
    let infoRowsSkipped = 0
    let e24RowsSkipped = 0
    let updatedRows = 0
    let lockAcquired = false
    let nokautFetchMs = 0
    let stockFetchMs = 0
    let infoFetchMs = 0

    // Full and light sync use separate locks so the full run is never starved by
    // the light sync's frequent/long lock holds (they touch disjoint rows).
    const lockName = isFullSync ? CATALOG_LOCK_NAME : INVENTORY_LOCK_NAME

    try {
        lockAcquired = await acquireSyncLock(supabase, lockOwner, lockName)

        if (!lockAcquired) {
            await logSyncRun(supabase, {
                p_status: 'skipped_lock',
                p_updated_rows: 0,
                p_inventory_rows_parsed: 0,
                p_info_rows_parsed: 0,
                p_nokaut_rows_parsed: 0,
                p_stock_rows_skipped: 0,
                p_info_rows_skipped: 0,
                p_lock_acquired: false,
                p_lock_owner: lockOwner,
                p_duration_ms: Date.now() - runStartedAt,
                p_error_message: 'Skipped: another inventory sync run is already in progress.',
            })

            return NextResponse.json(
                {
                    success: true,
                    skipped: true,
                    reason: 'inventory_sync_locked',
                },
                { status: 202 }
            )
        }

        // The Nokaut catalogue export is enormous (17+ MB) and is only actually used
        // for the full-sync path below (categories, translations, product upserts) --
        // in light `inventory` mode its sole use is contributing to the
        // is_promotional flag. Fetching and parsing 17+ MB every single minute for
        // one boolean is wasteful, and repeatedly hitting an expensive
        // dynamically-generated export at that frequency is a plausible trigger for
        // rate/frequency-based rejections from the supplier (seen as sporadic
        // HTTP 421s) that a once-daily full sync wouldn't provoke. Promotional flags
        // sourced from Nokaut specifically now refresh once a day instead of every
        // minute; flags sourced from the (much smaller) E24 feed are unaffected.
        const [nokautFetch, stockFetch, infoFetch, e24Fetch] = await Promise.all([
            isFullSync
                ? fetchNokautFeed(nokautFeedUrl)
                : Promise.resolve<FeedFetchResult>({ content: '', durationMs: 0 }),
            fetchFeedTolerant('Stock', stockFeedUrl),
            fetchFeedTolerant('Info', infoFeedUrl),
            fetchFeedTolerant('E24', e24FeedUrl),
        ])

        nokautFetchMs = nokautFetch.durationMs
        stockFetchMs = stockFetch.durationMs
        infoFetchMs = infoFetch.durationMs
        const e24FetchMs = e24Fetch.durationMs

        nokautRows = parseNokautFeed(nokautFetch.content)
        // Count Nokaut offers before the E24 concat below, so full-mode can tell
        // whether the (flaky, on-demand) Nokaut catalogue feed actually returned
        // anything this run.
        const parseNokautOnlyCount = nokautRows.length

        const stockParseResult = parseStockFeed(stockFetch.content)
        stockRows = stockParseResult.rows
        stockRowsSkipped = stockParseResult.skippedRows

        const infoParseResult = parseInfoFeed(infoFetch.content)
        infoRows = infoParseResult.rows
        infoRowsSkipped = infoParseResult.skippedRows

        const e24ParseResult = parseE24Feed(e24Fetch.content)
        e24Rows = e24ParseResult.rows
        e24RowsSkipped = e24ParseResult.skippedRows

        // include E24 product offers alongside Nokaut offers for full sync upserts
        nokautRows = nokautRows.concat(
            e24Rows.map((r) => ({
                co: r.co,
                nazwa: r.nazwa,
                opis: r.opis,
                url_produktu: r.url_produktu,
                zdjecie_glowne: r.zdjecie_glowne,
                zdjecia_produktu_pozostale: r.zdjecia_produktu_pozostale || [],
                sku_nokaut: r.sku_nokaut,
                brand: r.brand,
                category_path: r.category_path,
                is_promotional: r.is_promotional,
            } as NokautOfferRow))
        )

        const promotionalBySku = new Map<string, boolean>()
        for (const row of nokautRows) {
            const sku = row.sku_nokaut?.trim()
            if (!sku) continue
            promotionalBySku.set(sku, Boolean(row.is_promotional))
        }
        for (const row of e24Rows) {
            const sku = row.sku_nokaut?.trim()
            if (!sku) continue
            promotionalBySku.set(sku, Boolean(row.is_promotional))
        }

        const inventoryBySku = new Map<string, {
            sku: string
            quantity: number
            net_price: number | null
            gross_price: number | null
        }>()

        for (const row of stockRows) {
            inventoryBySku.set(row.sku, {
                sku: row.sku,
                quantity: row.stan,
                net_price: row.netto,
                gross_price: row.brutto,
            })
        }

        for (const row of e24Rows) {
            const sku = row.sku_nokaut || ''
            if (!sku) continue
            const existing = inventoryBySku.get(sku)
            const qty = row.quantity != null && Number.isFinite(Number(row.quantity)) ? Number(row.quantity) : 0
            if (existing) {
                existing.quantity = qty
                existing.net_price = existing.net_price ?? row.netto
                existing.gross_price = existing.gross_price ?? row.brutto
                continue
            }

            inventoryBySku.set(sku, {
                sku,
                quantity: qty,
                net_price: row.netto ?? null,
                gross_price: row.brutto ?? null,
            })
        }

        const inventoryPayload = Array.from(inventoryBySku.values())

        if (!isFullSync) {
            const infoPayload = infoRows.map((row) => ({
                sku: row.sku,
                ean: row.ena,
                code_cn: row.cn,
                weight_kg: row.waga,
            }))

            const { data, error } = await supabase.rpc('sync_supplier_inventory', {
                p_inventory: inventoryPayload,
                p_info: infoPayload,
            } as never)

            if (error) {
                throw new Error(`Inventory RPC failed: ${error.message}`)
            }

            const rpcRows = (data || []) as Array<{ updated_rows: number }>
            updatedRows = rpcRows[0]?.updated_rows || 0
            updatedRows += await updatePromotionalFlagsBySku(supabase, promotionalBySku)

            await logSyncRun(supabase, {
                p_status: 'success',
                p_updated_rows: updatedRows,
                p_inventory_rows_parsed: inventoryPayload.length,
                p_info_rows_parsed: infoRows.length,
                p_nokaut_rows_parsed: nokautRows.length,
                p_stock_rows_skipped: stockRowsSkipped,
                p_info_rows_skipped: infoRowsSkipped,
                p_lock_acquired: true,
                p_lock_owner: lockOwner,
                p_duration_ms: Date.now() - runStartedAt,
                p_nokaut_fetch_ms: nokautFetchMs,
                p_stock_fetch_ms: stockFetchMs,
                p_info_fetch_ms: infoFetchMs,
                p_error_message: null,
            })

            return NextResponse.json({
                success: true,
                mode: 'inventory',
                updatedRows,
                inventoryRowsParsed: inventoryPayload.length,
                infoRowsParsed: infoRows.length,
                nokautRowsParsed: nokautRows.length,
                e24RowsParsed: e24Rows.length,
                skippedRows: {
                    stock: stockRowsSkipped,
                    info: infoRowsSkipped,
                    e24: e24RowsSkipped,
                },
                lockOwner,
                syncedAt: new Date().toISOString(),
            })
        }

        // ---- full sync: discover and insert brand-new catalogue products ----
        // Existing products are kept current by the light inventory run
        // (stock/price/info via RPC). Full mode's job is ONLY to add products
        // that don't exist yet, so the catalogue can grow. Restricting the heavy
        // path (translation + upserts) to new SKUs keeps every run inside the
        // Worker subrequest/time budget and never overwrites existing product
        // data or translations.
        const stockBySku = new Map(stockRows.map((row) => [row.sku, row]))
        const infoBySku = new Map(infoRows.map((row) => [row.sku, row]))

        // Deduplicate catalogue offers by SKU (Nokaut + E24, first wins) and keep
        // only offers complete enough to become a product (SKU + title + category).
        const offerBySku = new Map<string, NokautOfferRow>()
        for (const offer of nokautRows) {
            const sku = offer.sku_nokaut?.trim() || ''
            const title = offer.nazwa?.trim() || ''
            const categoryPath = offer.category_path?.trim() || ''
            if (!sku || !title || !categoryPath) continue
            if (!offerBySku.has(sku)) {
                offerBySku.set(sku, offer)
            }
        }

        const nokautOffersParsed = parseNokautOnlyCount
        let catalogWarning: string | null = null
        if (nokautFeedUrl && nokautOffersParsed === 0) {
            catalogWarning = `Nokaut catalogue feed produced 0 offers (${nokautFetch.content.length} bytes); catalogue limited to E24 this run.`
            console.warn(`[inventory-sync] ${catalogWarning}`)
        }

        const candidateSkus = Array.from(offerBySku.keys())
        const existingBySku = await fetchExistingProductMeta(supabase, candidateSkus)

        const newOffers = candidateSkus
            .filter((sku) => !existingBySku.has(sku))
            .map((sku) => offerBySku.get(sku) as NokautOfferRow)

        const totalNewCandidates = newOffers.length
        const offersToProcess = newOffers.slice(0, FULL_SYNC_MAX_NEW_PRODUCTS)
        const deferredNewProducts = Math.max(0, totalNewCandidates - offersToProcess.length)

        let newProductsInserted = 0

        if (offersToProcess.length > 0) {
            const processCategoryPaths = offersToProcess
                .map((row) => row.category_path || '')
                .filter(Boolean)

            const processCategoryLeafNames = processCategoryPaths.map((path) => {
                const parts = path.split('/').map((part) => part.trim()).filter(Boolean)
                return parts[parts.length - 1] || path
            })

            const titleTranslations = skipTranslation
                ? new Map<string, string>()
                : await translateUniqueMap(
                    offersToProcess.map((row) => row.nazwa || ''),
                    { sourceLang: 'PL', targetLang: 'EN' }
                )

            const descriptionTranslations = skipTranslation
                ? new Map<string, string>()
                : await translateUniqueMap(
                    offersToProcess.map((row) => normalizeForTranslation(row.opis)),
                    { sourceLang: 'PL', targetLang: 'EN' }
                )

            const categoryTranslations = skipTranslation
                ? new Map<string, string>()
                : await translateUniqueMap(
                    processCategoryLeafNames,
                    { sourceLang: 'PL', targetLang: 'EN' }
                )

            const categoryIdByPath = await upsertCategories(supabase, processCategoryPaths, categoryTranslations)

            const insertPayload: ProductInsert[] = offersToProcess
                .map((offer) => {
                    const sku = offer.sku_nokaut?.trim() || ''
                    const stock = stockBySku.get(sku)
                    const info = infoBySku.get(sku)
                    const categoryPath = offer.category_path || ''
                    const categoryId = categoryIdByPath.get(categoryPath)
                    const sourceTitle = offer.nazwa?.trim() || ''
                    const sourceDescription = offer.opis?.trim() || null
                    const sourceDescriptionForTranslation = normalizeForTranslation(sourceDescription)

                    if (!sku || !sourceTitle || !categoryId) {
                        return null
                    }

                    const computedSlug = slugify(`${sourceTitle}-${sku}`) || slugify(sku)

                    const imageUrls = [
                        offer.zdjecie_glowne,
                        ...(offer.zdjecia_produktu_pozostale || []),
                    ].filter(Boolean) as string[]

                    const uniqueImageUrls = Array.from(new Set(imageUrls))
                    const translatedTitle = titleTranslations.get(sourceTitle) || null
                    const translatedDescription = sourceDescriptionForTranslation
                        ? (descriptionTranslations.get(sourceDescriptionForTranslation) || null)
                        : null

                    const payload: ProductInsert = {
                        sku,
                        title: sourceTitle,
                        slug: computedSlug,
                        brand: offer.brand,
                        description: sourceDescription,
                        title_translations: {
                            pl: sourceTitle,
                            en: translatedTitle,
                        },
                        description_translations: translatedDescription
                            ? {
                                pl: sourceDescription,
                                en: translatedDescription,
                            }
                            : null,
                        price_retail: stock?.brutto ?? 0,
                        price_wholesale: stock?.netto ?? 0,
                        inventory_count: stock?.stan ?? 0,
                        category_id: categoryId,
                        image_urls: uniqueImageUrls.length > 0 ? uniqueImageUrls : null,
                        specifications: {
                            source_url_produktu: offer.url_produktu,
                            source_cn: info?.cn || null,
                            source_ena: info?.ena || null,
                            source_waga: info?.waga ?? null,
                        },
                        source_co: offer.co,
                        source_nazwa: offer.nazwa,
                        source_opis: offer.opis,
                        source_url_produktu: offer.url_produktu,
                        source_zdjecie_glowne: offer.zdjecie_glowne,
                        source_zdjecia_produktu_pozostale: offer.zdjecia_produktu_pozostale,
                        source_sku_nokaut: sku,
                        source_sku_stan: stock?.sku || null,
                        source_stan: stock?.stan ?? null,
                        source_netto: stock?.netto ?? null,
                        source_brutto: stock?.brutto ?? null,
                        source_sku_info: info?.sku || null,
                        source_ena: info?.ena || null,
                        source_cn: info?.cn || null,
                        source_waga: info?.waga ?? null,
                        is_promotional: offer.is_promotional,
                        updated_at: new Date().toISOString(),
                    }

                    return payload
                })
                .filter((row): row is ProductInsert => Boolean(row))

            // onConflict:'sku' keeps this safe even if a SKU was created between
            // the existence check and this write (concurrent run / race).
            for (const chunk of chunkArray(insertPayload, 200)) {
                const { error } = await supabase
                    .from('products')
                    .upsert(chunk as never, { onConflict: 'sku' })

                if (error) {
                    throw new Error(`Product insert failed: ${error.message}`)
                }

                newProductsInserted += chunk.length
            }
        }

        updatedRows = newProductsInserted

        // Stock SKUs with no catalogue entry at all cannot become products --
        // surfaced for visibility into the stock-vs-catalogue gap.
        const stockOnlySkus = stockRows.reduce(
            (count, row) => (offerBySku.has(row.sku) || existingBySku.has(row.sku) ? count : count + 1),
            0
        )

        const fullWarningParts: string[] = []
        if (catalogWarning) fullWarningParts.push(catalogWarning)
        if (deferredNewProducts > 0) {
            fullWarningParts.push(`${deferredNewProducts} new product(s) deferred to the next full run (cap ${FULL_SYNC_MAX_NEW_PRODUCTS}).`)
        }
        const fullWarning = fullWarningParts.length > 0 ? fullWarningParts.join(' ') : null

        await logSyncRun(supabase, {
            p_status: 'success',
            p_updated_rows: updatedRows,
            p_inventory_rows_parsed: inventoryPayload.length,
            p_info_rows_parsed: infoRows.length,
            p_nokaut_rows_parsed: nokautRows.length,
            p_stock_rows_skipped: stockRowsSkipped,
            p_info_rows_skipped: infoRowsSkipped,
            p_lock_acquired: true,
            p_lock_owner: lockOwner,
            p_duration_ms: Date.now() - runStartedAt,
            p_nokaut_fetch_ms: nokautFetchMs,
            p_stock_fetch_ms: stockFetchMs,
            p_info_fetch_ms: infoFetchMs,
            p_error_message: fullWarning,
        })

        return NextResponse.json({
            success: true,
            mode: 'full',
            newProductsInserted,
            deferredNewProducts,
            totalNewCandidates,
            maxNewPerRun: FULL_SYNC_MAX_NEW_PRODUCTS,
            stockOnlySkus,
            inventoryRowsParsed: inventoryPayload.length,
            infoRowsParsed: infoRows.length,
            nokautRowsParsed: nokautRows.length,
            nokautOffersParsed,
            e24RowsParsed: e24Rows.length,
            catalogWarning,
            skippedRows: {
                stock: stockRowsSkipped,
                info: infoRowsSkipped,
                e24: e24RowsSkipped,
            },
            lockOwner,
            sourceColumns: sourceConfig.columns,
            syncedAt: new Date().toISOString(),
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Inventory sync failed'

        await logSyncRun(supabase, {
            p_status: 'failed',
            p_updated_rows: updatedRows,
            p_inventory_rows_parsed: stockRows.length,
            p_info_rows_parsed: infoRows.length,
            p_nokaut_rows_parsed: nokautRows.length,
            p_stock_rows_skipped: stockRowsSkipped,
            p_info_rows_skipped: infoRowsSkipped,
            p_lock_acquired: lockAcquired,
            p_lock_owner: lockOwner,
            p_duration_ms: Date.now() - runStartedAt,
            p_nokaut_fetch_ms: nokautFetchMs,
            p_stock_fetch_ms: stockFetchMs,
            p_info_fetch_ms: infoFetchMs,
            p_error_message: message,
        })

        throw error
    } finally {
        if (lockAcquired) {
            await releaseSyncLock(supabase, lockOwner, lockName)
        }
    }
}

export async function GET(request: NextRequest) {
    try {
        return await runSync(request)
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Inventory sync failed'
        return NextResponse.json(
            {
                error: errorMessage,
                stack: process.env.NODE_ENV === 'development' && error instanceof Error ? error.stack : undefined,
            },
            { status: 500 }
        )
    }
}

export async function POST(request: NextRequest) {
    try {
        return await runSync(request)
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Inventory sync failed'
        return NextResponse.json(
            {
                error: errorMessage,
                stack: process.env.NODE_ENV === 'development' && error instanceof Error ? error.stack : undefined,
            },
            { status: 500 }
        )
    }
}
