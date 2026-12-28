import type { HTTPRequest, HTTPResponse, Page } from 'puppeteer-core'
import { expect, it, vi } from 'vitest'
import { managedFontResponses } from '../server/managedFontResponses.ts'
import { withWebFontLinks, webFontsUrl, WEB_FONTS } from '../shared/webFonts.ts'

const sheet = webFontsUrl([WEB_FONTS[0]!])
const html = withWebFontLinks('<p style="font-family:Inter">Sample</p>')
const face = 'https://fonts.gstatic.com/s/inter/v1/example.woff2'
const body = Buffer.from(`@font-face{font-family:Inter;src:url(${face})}`)
const headers = {
  'content-length': String(body.length),
  'content-type': 'text/css',
  'cache-control': 'public, max-age=60',
  'access-control-allow-origin': '*',
  vary: 'User-Agent, Accept-Encoding',
}

function fixture(agent: string) {
  const main = {}
  let respond: (response: HTTPResponse) => void
  const page = {
    mainFrame: () => main,
    on: (_name: string, handle: typeof respond) => {
      respond = handle
    },
  } as unknown as Page
  const read = managedFontResponses(page, html)!
  const request = (extra = {}, url = sheet) =>
    ({
      url: () => url,
      method: () => 'GET',
      frame: () => main,
      redirectChain: () => [],
      headers: () => ({ 'user-agent': agent, ...extra }),
      resourceType: () => (url === sheet ? 'stylesheet' : 'font'),
    }) as unknown as HTTPRequest
  return {
    page,
    read,
    request,
    async receive(overrides = {}, status = 200) {
      const req = request()
      expect(await read(req)).toBeUndefined()
      respond({
        request: () => req,
        status: () => status,
        url: () => sheet,
        headers: () => ({ ...headers, ...overrides }),
        buffer: async () => body,
      } as unknown as HTTPResponse)
      // A face request waits for the stylesheet response to be processed.
      await read(request({}, face))
    },
  }
}

it('honors remaining lifetime, request variants, and the exact generated link', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  try {
    const a = fixture('browser')
    await a.receive({ age: '58', 'content-encoding': 'gzip' })
    const b = fixture('browser')
    const hit = await b.read(b.request())
    expect(hit?.body).toEqual(body)
    expect(hit?.headers).not.toHaveProperty('content-encoding')
    expect(await b.read(b.request({ 'user-agent': 'different' }))).toBeUndefined()
    expect(await b.read(b.request({ cookie: 'private' }))).toBeUndefined()
    expect(await b.read(b.request({ authorization: 'private' }))).toBeUndefined()
    expect(managedFontResponses(a.page, html.replace('data-doop-webfonts', ''))).toBeUndefined()
    expect(managedFontResponses(a.page, html.replace('display=swap', 'display=swap&amp;text=private'))).toBeUndefined()
    now.mockReturnValue(102_000)
    expect(await b.read(b.request())).toBeUndefined()
  } finally {
    now.mockRestore()
  }
})

it.each([
  { 'cache-control': 'private, max-age=60' },
  { 'cache-control': 'public, no-store, max-age=60' },
  { 'cache-control': 'public, max-age=60, no-cache' },
  { 'cache-control': 'public, max-age=60, s-maxage=0' },
  { 'cache-control': 'public' },
  { 'set-cookie': 'session=private' },
  { 'access-control-allow-origin': 'https://example.org' },
  { vary: '*' },
  { vary: 'Cookie' },
  { age: '61' },
  { 'content-type': 'text/html' },
  { 'content-length': '1000000' },
])('leaves a non-reusable response to the browser %j', async (overrides) => {
  const { read, request, receive } = fixture('miss')
  await receive(overrides)
  expect(await read(request())).toBeUndefined()
})

it('does not keep errors or redirects', async () => {
  const { read, request, receive } = fixture('error')
  await receive({}, 404)
  await receive({}, 302)
  expect(await read(request())).toBeUndefined()
})
