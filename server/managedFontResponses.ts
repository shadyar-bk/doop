import type { HTTPRequest, HTTPResponse, Page } from 'puppeteer-core'
import { managedWebFontsUrl } from '../shared/webFonts.ts'

// Only public responses from a managed stylesheet and the WOFF2 files it names.
// Chrome still makes every cold request and decides which faces the page needs.
const MAX_BODY = 256 * 1024
const MAX_ENTRIES = 64
type Entry = { until: number; headers: Record<string, string>; body: Buffer }
const entries = new Map<string, Entry>()
const variants = [
  'user-agent',
  'accept',
  'accept-language',
  'accept-encoding',
  'origin',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
]

function expires(headers: Record<string, string>, now: number) {
  const directives =
    headers['cache-control']
      ?.toLowerCase()
      .split(',')
      .map((part) => part.trim()) ?? []
  const max = directives.filter((part) => part.startsWith('max-age='))
  if (!directives.includes('public') || max.length !== 1 || !/^max-age=\d+$/.test(max[0]!)) return 0
  if (directives.some((part) => /^(?:private|no-cache|no-store|s-maxage)\b/.test(part))) return 0
  if ('set-cookie' in headers || 'pragma' in headers || 'content-range' in headers) return 0
  if (headers['access-control-allow-origin'] !== '*' || 'access-control-allow-credentials' in headers) return 0
  if (
    headers.vary
      ?.toLowerCase()
      .split(',')
      .some((name) => !variants.includes(name.trim()))
  )
    return 0
  if (headers.age && !/^\d+$/.test(headers.age)) return 0
  const date = headers.date ? Date.parse(headers.date) : now
  const age = Math.max(now - date, Number(headers.age ?? 0) * 1000, 0)
  return now + Math.min(300_000, Number(max[0]!.slice(8)) * 1000 - age)
}

export function managedFontResponses(page: Page, html: string) {
  const sheet = managedWebFontsUrl(html)
  if (!sheet) return
  const faces = new Set<string>()
  let readingSheet: Promise<void> | undefined
  const misses = new WeakMap<HTTPRequest, string>()

  function noteFaces(body: Buffer) {
    for (const match of body
      .toString()
      .matchAll(/url\(['"]?(https:\/\/fonts\.gstatic\.com\/s\/[a-z0-9]+\/v\d+\/[\w-]+\.woff2)['"]?\)/g))
      faces.add(match[1]!)
  }

  async function remember(response: HTTPResponse) {
    const request = response.request()
    const key = misses.get(request)
    if (!key || response.status() !== 200 || response.url() !== request.url()) return
    const headers = response.headers()
    const css = request.url() === sheet
    const mime = headers['content-type']?.split(';')[0]?.trim()
    if (mime !== (css ? 'text/css' : 'font/woff2')) return
    const length = Number(headers['content-length'])
    if (!(length > 0 && length <= MAX_BODY)) return
    const now = Date.now()
    const until = expires(headers, now)
    if (!css && !(until > now)) return
    const body = await response.buffer()
    if (!body.length || body.length > MAX_BODY || (!headers['content-encoding'] && length !== body.length)) return
    if (css) {
      noteFaces(body)
      if (!faces.size) return
    } else if (body.toString('ascii', 0, 4) !== 'wOF2' || body.length < 48 || body.readUInt32BE(8) !== body.length)
      return
    if (!(until > Date.now())) return
    // CDP returns decoded bytes. Chrome computes their length when fulfilling the request.
    const replay = { ...headers }
    for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) delete replay[name]
    if (JSON.stringify(replay).length > 8192) return
    entries.delete(key)
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!)
    entries.set(key, { until, body, headers: replay })
  }
  // A failed request or a context closed before body delivery is simply a miss.
  page.on('response', (response) => {
    const saved = remember(response).catch(() => {})
    if (response.url() === sheet) readingSheet = saved
  })

  return async (request: HTTPRequest) => {
    const url = request.url()
    if (url === sheet) {
      if (request.resourceType() !== 'stylesheet') return
    } else {
      if (request.resourceType() !== 'font' || !url.startsWith('https://fonts.gstatic.com/s/')) return
      // Chrome can request a face while CDP is still returning the stylesheet bytes.
      await readingSheet
      if (!faces.has(url)) return
    }
    if (request.method() !== 'GET' || request.frame() !== page.mainFrame() || request.redirectChain().length) return
    const headers = request.headers()
    if (['authorization', 'cookie', 'range', 'cache-control', 'pragma'].some((name) => name in headers)) return
    if (headers.origin && headers.origin !== 'null') return
    const key = JSON.stringify([url, ...variants.map((name) => headers[name])])
    if (key.length > 4096) return
    const hit = entries.get(key)
    if (hit && hit.until > Date.now()) {
      if (url === sheet) noteFaces(hit.body)
      return { status: 200, headers: hit.headers, body: hit.body }
    }
    misses.set(request, key)
    return
  }
}
