const DEFAULT_DEEPL_API_URL = 'https://api-free.deepl.com/v2/translate'
const GOOGLE_TRANSLATE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single'

// A single translation request must never hang. Google's public endpoint
// throttles Cloudflare's egress IPs hard, and without a deadline those requests
// would hang until the Worker is killed -- taking down the whole sync run before
// it can insert anything. With a deadline a blocked request aborts quickly and
// the caller falls back to the original text instead.
const TRANSLATE_REQUEST_TIMEOUT_MS = 8000
// DeepL batches up to 40 texts per request, so it gets a longer deadline than a
// single-text Google request, while still never hanging the run indefinitely.
const DEEPL_REQUEST_TIMEOUT_MS = 20000

async function fetchWithTimeout(
    input: string,
    init: RequestInit,
    timeoutMs: number
): Promise<Response> {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
    try {
        return await fetch(input, { ...init, signal: controller.signal })
    } finally {
        clearTimeout(timeoutId)
    }
}

type DeepLTranslationResponse = {
    translations: Array<{
        text: string
    }>
}

type GoogleTranslateResponse = Array<
    Array<[string, string, unknown, unknown]>
>

export type TranslateTextOptions = {
    sourceLang?: 'PL' | 'EN'
    targetLang?: 'EN' | 'EN-GB' | 'EN-US' | 'PL'
    html?: boolean
}

function getDeepLConfig() {
    const apiKey = process.env.DEEPL_API_KEY
    const apiUrl = process.env.DEEPL_API_URL || DEFAULT_DEEPL_API_URL
    return { apiKey, apiUrl }
}

function normalizeLangCode(lang: string | undefined, fallback: 'pl' | 'en'): 'pl' | 'en' {
    if (!lang) return fallback
    return lang.toLowerCase().startsWith('pl') ? 'pl' : 'en'
}

async function mapWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    const results = new Array<R>(items.length)
    let cursor = 0

    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (true) {
            const index = cursor
            cursor += 1
            if (index >= items.length) {
                break
            }

            results[index] = await worker(items[index], index)
        }
    })

    await Promise.all(runners)
    return results
}

async function translateWithGooglePublic(
    text: string,
    sourceLang: 'pl' | 'en',
    targetLang: 'pl' | 'en'
): Promise<string> {
    const url = new URL(GOOGLE_TRANSLATE_ENDPOINT)
    url.searchParams.set('client', 'gtx')
    url.searchParams.set('sl', sourceLang)
    url.searchParams.set('tl', targetLang)
    url.searchParams.set('dt', 't')
    url.searchParams.set('q', text)

    const response = await fetchWithTimeout(url.toString(), {
        method: 'GET',
        headers: {
            'User-Agent': 'Polish-ecommerce-free-translate/1.0',
        },
        cache: 'no-store',
    }, TRANSLATE_REQUEST_TIMEOUT_MS)

    if (!response.ok) {
        const body = await response.text()
        throw new Error(`Free translation failed (${response.status}): ${body}`)
    }

    const json = await response.json() as GoogleTranslateResponse
    const translatedText = (json?.[0] || [])
        .map((segment) => segment?.[0] || '')
        .join('')
        .trim()

    return translatedText || text
}

export async function translateTexts(
    texts: string[],
    options: TranslateTextOptions = {}
): Promise<string[]> {
    const cleanTexts = texts.map((text) => text.trim())
    if (cleanTexts.length === 0) {
        return []
    }

    const { apiKey, apiUrl } = getDeepLConfig()

    if (!apiKey) {
        const sourceLang = normalizeLangCode(options.sourceLang, 'pl')
        const targetLang = normalizeLangCode(options.targetLang, 'en')

        // Circuit breaker: the public Google endpoint frequently blocks our host
        // outright. A per-request timeout alone is not enough -- hundreds of texts
        // each waiting out the timeout would still exhaust the run's time budget.
        // So once failures pile up we stop calling Google entirely and fall back
        // to the original text for the remaining items, keeping the run bounded.
        const GOOGLE_FAILURE_LIMIT = 5
        let failureCount = 0
        let circuitOpen = false

        return mapWithConcurrency(cleanTexts, 4, async (text, index) => {
            if (circuitOpen) {
                return cleanTexts[index]
            }
            try {
                const translated = await translateWithGooglePublic(text, sourceLang, targetLang)
                failureCount = 0
                return translated
            } catch {
                failureCount += 1
                if (failureCount >= GOOGLE_FAILURE_LIMIT) {
                    circuitOpen = true
                }
                return cleanTexts[index]
            }
        })
    }

    // DeepL rejects very large requests (too many text params / body size), so
    // translate in bounded batches and preserve input order.
    const DEEPL_BATCH_SIZE = 40
    const results: string[] = []

    for (let start = 0; start < cleanTexts.length; start += DEEPL_BATCH_SIZE) {
        const batch = cleanTexts.slice(start, start + DEEPL_BATCH_SIZE)
        const formData = new URLSearchParams()

        formData.set('auth_key', apiKey)
        formData.set('source_lang', options.sourceLang || 'PL')
        formData.set('target_lang', options.targetLang || 'EN')
        formData.set('preserve_formatting', '1')
        formData.set('split_sentences', 'nonewlines')

        if (options.html) {
            formData.set('tag_handling', 'html')
        }

        for (const text of batch) {
            formData.append('text', text)
        }

        const response = await fetchWithTimeout(apiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'Polish-ecommerce-deepl-sync/1.0',
            },
            body: formData.toString(),
            cache: 'no-store',
        }, DEEPL_REQUEST_TIMEOUT_MS)

        if (!response.ok) {
            const responseText = await response.text()
            throw new Error(`DeepL translation failed (${response.status}): ${responseText}`)
        }

        const json = await response.json() as DeepLTranslationResponse
        for (const entry of json.translations) {
            results.push(entry.text)
        }
    }

    return results
}

export async function translateUniqueMap(
    values: string[],
    options: TranslateTextOptions = {}
): Promise<Map<string, string>> {
    const uniqueValues = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
    const translated = await translateTexts(uniqueValues, options)

    const map = new Map<string, string>()
    uniqueValues.forEach((value, index) => {
        map.set(value, translated[index] || value)
    })

    return map
}
