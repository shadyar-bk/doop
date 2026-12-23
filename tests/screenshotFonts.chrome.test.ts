import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withSettleMarker } from '../server/quickScreenshot.ts'
import { FONT_SETTLE_MS, settleFonts } from '../server/renderFonts.ts'
import { findBrowserPath, measureContent, openIsolatedPage, renderFrame } from '../server/screenshot.ts'
import { store } from '../server/store.ts'
import type { Frame } from '../shared/types.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* the frames' canvas in memory, as the entry point that renders them opens it */
store.init([{ id: 'fonts-canvas', name: 'Fonts', createdAt: 0, updatedAt: 0, frames: [] }])

/**
 * A frame's fonts are in its screenshot. A face declared in a linked
 * stylesheet (how a frame loads Google Fonts) is requested only once layout
 * needs it, after Chrome has fired `load`, so a capture taken at `load`
 * showed the fallback whenever the font file was slower than the render.
 */

const FONT = fs.readFileSync(new URL('./fixtures/fonts/nunito-sans-bold-italic.woff2', import.meta.url))
const FACE =
  "font-family:Probe;font-weight:700;font-style:italic;font-display:swap;src:url(/a/font.woff2?delay={delay}) format('woff2')"
const TEXT = '<p style="font:italic 700 32px Probe, serif;margin:0">Hamburgefonts</p>'

/* the asset origin: font files (optionally delayed or never answered), a
   stylesheet declaring the face, and a 404 */
let server: http.Server
let origin = ''

function serve(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://assets')
  if (url.pathname === '/a/hang.woff2') return
  setTimeout(
    () => {
      if (url.pathname === '/a/face.css') {
        const delay = url.searchParams.get('font-delay') ?? '0'
        res.writeHead(200, { 'content-type': 'text/css' }).end(`@font-face{${FACE.replace('{delay}', delay)}}`)
      } else if (url.pathname === '/a/font.woff2') {
        res.writeHead(200, { 'content-type': 'font/woff2', 'access-control-allow-origin': '*' }).end(FONT)
      } else {
        res.writeHead(404).end()
      }
    },
    Number(url.searchParams.get('delay') ?? 0),
  )
}

beforeAll(async () => {
  server = http.createServer(serve)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  stubEnv('BETTER_AUTH_URL', origin)
})

afterAll(async () => {
  unstubAllEnvs()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

const frame = (head: string): Frame => ({
  id: 'fonts',
  canvasId: 'fonts-canvas',
  name: 'Fonts',
  html: `<!doctype html><html><head>${head}</head><body style="margin:0">${TEXT}</body></html>`,
  x: 0,
  y: 0,
  width: 320,
  height: 80,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
})

const inlineFace = (delay: number): Frame =>
  frame(`<style>@font-face{${FACE.replace('{delay}', String(delay))}}</style>`)
describe.skipIf(!findBrowserPath())('font readiness in server renders', () => {
  it.each(['', 'href=""', 'href=" \t\n\r\f "'])(
    'ignores a blank stylesheet URL (%s) even with a base',
    async (attr) => {
      const { page, close } = await openIsolatedPage()
      try {
        const head = `<base href="${origin}/"><link rel="stylesheet" ${attr}>`
        await page.setContent(frame(head).html)
        expect(await settleFonts(page.mainFrame(), 300)).toBe('loaded')
      } finally {
        await close()
      }
    },
  )

  it('captures and fits the same text with an empty link as without it', async () => {
    const blank = frame('<link rel="stylesheet" href="">')
    const control = frame('')
    expect((await renderFrame(blank)).equals(await renderFrame(control))).toBe(true)
    const measure = (input: Frame) => measureContent(input, (probe) => probe.height(input.width, input.height))
    expect(await measure(blank)).toEqual(await measure(control))
  }, 30_000)

  it('runs the serialized quick marker without waiting out a blank link', async () => {
    const { page, close } = await openIsolatedPage()
    try {
      await page.setContent(withSettleMarker(frame('<link rel="stylesheet" href="">').html, false, 0))
      /* waiting one out would take the whole FONT_SETTLE_MS */
      await page.waitForSelector('html[data-doop-render-settled]', { timeout: FONT_SETTLE_MS - 1000 })
    } finally {
      await close()
    }
  })

  it('waits for a real stylesheet assigned between checks', async () => {
    const { page, close } = await openIsolatedPage()
    try {
      await page.setContent(frame(`<base href="${origin}/"><link rel="stylesheet" href="">`).html)
      expect(await settleFonts(page.mainFrame(), 300)).toBe('loaded')
      await page.$eval('link', (link) => link.setAttribute('href', '/a/face.css?delay=300&font-delay=150'))
      expect(await settleFonts(page.mainFrame())).toBe('loaded')
      expect(
        await page.evaluate(() =>
          Array.from(document.fonts).some((face) => face.family === 'Probe' && face.status === 'loaded'),
        ),
      ).toBe(true)
    } finally {
      await close()
    }
  })

  it('captures a face from a linked stylesheet whose file arrives after load', async () => {
    const withFont = await renderFrame(inlineFace(0))
    const fallback = await renderFrame(frame('<style>@font-face{font-family:Probe;src:url(/a/none.woff2)}</style>'))
    expect(withFont.equals(fallback)).toBe(false)

    const late = await renderFrame(
      frame('<link rel="stylesheet" href=""><link rel="stylesheet" href="/a/face.css?font-delay=1500">'),
    )
    expect(late.equals(withFont)).toBe(true)
  }, 60_000)

  it('waits a bounded time for a font that never arrives, then gives up', async () => {
    const { page, close } = await openIsolatedPage()
    try {
      await page.setContent(
        `<!doctype html><html><head><base href="${origin}/"></head>` +
          '<body><p style="font-family:Hang, serif">Waiting</p>' +
          '<style>@font-face{font-family:Hang;src:url(/a/hang.woff2)}</style></body></html>',
        { waitUntil: 'domcontentloaded' },
      )
      const started = Date.now()
      expect(await settleFonts(page.mainFrame(), 300)).toBe('timed out')
      expect(Date.now() - started).toBeLessThan(FONT_SETTLE_MS)
    } finally {
      await close()
    }
  }, 30_000)

  /* a stylesheet that failed before the wait began (a 404, or a CDN the render
     guard blocks) never fires load or error again: it must not hold the
     render until the deadline, nor skip the wait for the fonts */
  it('does not wait on a stylesheet that already failed', async () => {
    const { page, close } = await openIsolatedPage()
    try {
      await page.setContent(
        `<!doctype html><html><head><base href="${origin}/"><link rel="stylesheet" href="/a/missing.css">` +
          `<link rel="stylesheet" href="/a/face.css?font-delay=500"></head><body>${TEXT}</body></html>`,
      )
      /* a wait on it would run into the deadline and say so */
      expect(await settleFonts(page.mainFrame())).toBe('loaded')
      expect(await page.evaluate(() => document.fonts.check('italic 700 32px Probe'))).toBe(true)
    } finally {
      await close()
    }
  }, 30_000)

  it('reports loaded once the fonts the text uses are in', async () => {
    const { page, close } = await openIsolatedPage()
    try {
      await page.setContent(
        `<!doctype html><html><head><base href="${origin}/"><link rel="stylesheet" href="/a/face.css?font-delay=500"></head>` +
          `<body>${TEXT}</body></html>`,
      )
      expect(await settleFonts(page.mainFrame())).toBe('loaded')
      expect(await page.evaluate(() => document.fonts.check('italic 700 32px Probe'))).toBe(true)
    } finally {
      await close()
    }
  }, 30_000)
})
