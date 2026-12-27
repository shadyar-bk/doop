import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot.ts'
import { fixtureUrl, pagePerTest } from './browser.ts'
import { counterZoom, layoutZoomFor } from '../src/lib/layoutZoom.ts'

type Rect = { x: number; y: number; width: number; height: number }
declare global {
  interface Window {
    testReady: boolean
    rect: (selector: string) => Promise<Rect>
    viewport: () => Promise<{ innerWidth: number; innerHeight: number; dpr: number }>
    shippedPath: FramePath
    zoom: (k: number, path?: FramePath) => Promise<{ width: number; height: number }>
  }
}
/* how FrameView styles a frame iframe under the world's layout zoom: Chromium
   takes the zoom as pixel density, WebKit gets it undone */
type FramePath = 'density' | 'counter'
const PATHS: FramePath[] = ['density', 'counter']

/* Past 100% the settled canvas zoom is a CSS zoom on the world. Chromium
   passes it into each frame document as pixel density; elsewhere the iframe
   element undoes it (zoom 1/k, scale k). Either way the document keeps its
   design-size viewport and rects. Zooming the document inside instead broke viewport units — a 100vh
   column grew k× and pushed its footer off the clipped bottom — and passing
   the world's zoom into the document made WebKit lay it out at the zoomed
   width. A real browser is needed: DOM emulators have no layout or zoom. */
describe('layout zoom', () => {
  it('stays within a float32 ulp of the settled zoom, clamped to [1, max]', () => {
    expect(layoutZoomFor(0.5, 3, false)).toBe(1)
    expect(layoutZoomFor(4, 3, false)).toBe(3)
    expect(layoutZoomFor(17, 16, false)).toBe(16)
    for (let zoom = 1; zoom <= 16; zoom += 0.0007) {
      expect(Math.abs(layoutZoomFor(zoom, 16, false) / zoom - 1)).toBeLessThan(2e-7)
    }
  })

  it('gives every layout zoom an iframe zoom that undoes it exactly in float32', () => {
    for (let zoom = 1; zoom <= 16; zoom += 0.0007) {
      const k = layoutZoomFor(zoom, 16, false)
      expect(Math.fround(Math.fround(k) * Math.fround(counterZoom(k)))).toBe(1)
    }
  })

  it('rounds a density-path zoom up to a whole number, so design sizes scale exactly', () => {
    expect(layoutZoomFor(0.5, 16, true)).toBe(1)
    expect(layoutZoomFor(2, 16, true)).toBe(2)
    expect(layoutZoomFor(2.0000001, 16, true)).toBe(2)
    expect(layoutZoomFor(2.01, 16, true)).toBe(3)
    expect(layoutZoomFor(17, 16, true)).toBe(16)
    for (let zoom = 1; zoom <= 16; zoom += 0.0007) {
      const k = layoutZoomFor(zoom, 16, true)
      expect(Number.isInteger(k)).toBe(true)
      expect(k).toBeGreaterThanOrEqual(zoom - 1e-3)
      expect(k).toBeLessThan(zoom + 1)
    }
  })
})

describe.skipIf(!findBrowserPath())('settled canvas zoom', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: 1 })
    await page.goto(fixtureUrl('frameRasterZoom.html'))
    await page.waitForFunction(() => window.testReady, { timeout: 60_000 })
  }, 60_000)

  it('takes the zoom as pixel density in Chromium, the path FrameView ships there', async () => {
    expect(await page.evaluate(() => window.shippedPath)).toBe('density')
  })

  it.each(PATHS)('scales the frame on screen while its document keeps the design viewport (%s)', async (path) => {
    await page.evaluate((p) => window.zoom(1, p), path)
    expect(await page.evaluate(() => window.viewport())).toEqual({ innerWidth: 400, innerHeight: 300, dpr: 1 })
    const box = await page.evaluate((p) => window.zoom(2, p), path)
    expect(box).toEqual({ width: 800, height: 600 })
    /* the density path draws the document at the zoom; the counter-zoom
       path leaves it at 1x for the engine to rasterize from the world */
    expect(await page.evaluate(() => window.viewport())).toEqual({
      innerWidth: 400,
      innerHeight: 300,
      dpr: path === 'density' ? 2 : 1,
    })
  })

  it.each(PATHS)('leaves a 100vh column and its bottom-anchored footer where they were (%s)', async (path) => {
    await page.evaluate((p) => window.zoom(1, p), path)
    const rest = {
      body: await page.evaluate(() => window.rect('body')),
      foot: await page.evaluate(() => window.rect('.foot')),
    }
    expect(rest.body).toEqual({ x: 0, y: 0, width: 400, height: 300 })
    expect(rest.foot.y).toBe(250)

    /* 1.31 and 1.1111 are zooms whose plain 1/k leaves the document's zoom at
       0.99999994 in float32, which nudged its layout off the design size */
    for (const k of [1.31, 1.1111, 1.5, 2, 3, 5.5, 8, 16]) {
      await page.evaluate(([k, p]) => window.zoom(k, p), [k, path] as const)
      expect(await page.evaluate(() => window.rect('body'))).toEqual(rest.body)
      expect(await page.evaluate(() => window.rect('.foot'))).toEqual(rest.foot)
    }
    await page.evaluate((p) => window.zoom(1, p), path)
    expect(await page.evaluate(() => window.rect('.foot'))).toEqual(rest.foot)
  })

  it('matches unmodified system text at 1x and preserves inherited font axes across renders', async () => {
    const frame = (await (await page.waitForSelector('iframe'))!.contentFrame())!
    const samples = Array.from(
      { length: 63 },
      (_, i) => `<span style="font-size:${10 + i}px">No sign-up HD streams Subtitles</span>`,
    ).join('')
    for (const [id, settings] of [
      ['auto', ''],
      ['custom', 'font-variation-settings:"wght" 650,"opsz" 21;font-optical-sizing:none'],
    ] as const) {
      const html = `<style>body{font:16px system-ui}span,h1{display:block;width:max-content}</style>
        <main id="${id}" style='${settings}'><h1 style="font-size:28px">Heading</h1>${samples}</main>`
      const expected = await page.evaluate((html) => {
        const baseline = document.createElement('iframe')
        document.body.append(baseline)
        const doc = baseline.contentDocument!
        doc.body.innerHTML = html
        const widths = Array.from(doc.querySelectorAll('h1,span'), (el) => el.getBoundingClientRect().width)
        baseline.remove()
        document.querySelector('iframe')!.contentWindow!.postMessage({ type: 'doop:html', html }, '*')
        return widths
      }, html)
      await frame.waitForSelector('#' + id)
      const widths = () => frame.$$eval('h1,span', (els) => els.map((el) => el.getBoundingClientRect().width))
      expect(await widths()).toEqual(expected)
      for (const zoom of [1.23, 2.3, 4, 8, 16, 1]) {
        await page.evaluate((k) => window.zoom(k), zoom)
        const actual = await widths()
        expect(Math.max(...actual.map((w, i) => Math.abs(w - expected[i]!))), id + zoom).toBeLessThan(0.1)
      }
      if (settings) {
        expect(await frame.$eval('span', (el) => getComputedStyle(el).fontVariationSettings)).toBe(
          '"opsz" 21, "wght" 650',
        )
      }
    }
  })

  it.each([1, 2])(
    'keeps system-font wrapping and centered controls fixed at device scale %i',
    async (deviceScaleFactor) => {
      await page.setViewport({ width: 1200, height: 900, deviceScaleFactor })
      await page.evaluate(() => {
        const frame = document.querySelector('iframe')!
        frame.style.width = '402px'
        frame.contentWindow!.postMessage(
          {
            type: 'doop:html',
            html: `<style>
        body{margin:0;padding:0 16px;font:400 14px/20px ui-sans-serif,system-ui,sans-serif}
        ul{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 20px;list-style:none;padding:0}
        li{display:flex;gap:6px}li::before{content:"";width:14px;flex:none}
        </style><div style="font-size:28px">Heading</div>
        <ul><li>No sign-up</li><li>No ads</li><li>HD streams</li><li>Subtitles</li></ul><div id="cta">Continue</div>`,
          },
          '*',
        )
      })
      await page.waitForFunction(async () => !!(await window.rect('#cta')))
      const measure = () =>
        page.evaluate(async () => {
          const labels = await Promise.all([1, 2, 3, 4].map((i) => window.rect(`li:nth-child(${i})`)))
          return [...labels.flatMap(({ x, y, width }) => [x, y, width]), (await window.rect('#cta')).y]
        })
      const original = await measure()
      for (const zoom of [0.54, 1.23, 2.3, 1.23, 0.54, 4, 8, 16, 1]) {
        await page.evaluate((k) => window.zoom(k), zoom)
        const positions = await measure()
        positions.forEach((value, i) => expect(Math.abs(value - original[i]!), 'zoom ' + zoom).toBeLessThan(0.1))
      }
    },
  )

  it('keeps 12px text distinct from 16px when moving from 3x to 4x density', async () => {
    const sizes = [10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48, 64, 72]
    await page.evaluate((sizes) => {
      const html =
        '<style>body{font-family:system-ui}span{display:block;width:max-content;white-space:nowrap}</style>' +
        sizes.map((size) => `<span id="s${size}" style="font-size:${size}px">The quick brown fox 123</span>`).join('')
      document.querySelector('iframe')!.contentWindow!.postMessage({ type: 'doop:html', html }, '*')
    }, sizes)
    await page.waitForFunction(async () => !!(await window.rect('#s72')))
    const widths = () =>
      page.evaluate((sizes) => Promise.all(sizes.map(async (n) => (await window.rect('#s' + n)).width)), sizes)
    const original = await widths()
    for (const zoom of [1.23, 2.3, 4, 8, 16, 1]) {
      await page.evaluate((k) => window.zoom(k), zoom)
      const actual = await widths()
      actual.forEach((w, i) => expect(Math.abs(w - original[i]!), `${sizes[i]}px at ${zoom}`).toBeLessThan(0.1))
    }
  })
})
