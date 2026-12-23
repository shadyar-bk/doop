import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { nextFrames, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

/* The editor page's own actions on the frames as they are now: the prototype player's start, which
   follows moves and hides without the page drawing again, and the outline of a hidden frame. That a
   frame drag renders neither the page nor the Layers rail is in canvasRenders.browser.test.ts. */
describe.skipIf(!findBrowserPath())('the editor page on frame changes', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    /* the image picker's input, which the page holds a ref to */
    await countRenders(page, { CanvasPage: 'input[accept="image/*,.svg,.pdf,application/pdf"]' })
    await openCanvasPage(page, [
      canvasFrame({ id: 'a', name: 'A', x: 0, y: 0, width: 200, height: 150 }),
      canvasFrame({ id: 'b', name: 'B', x: 260, y: 0, width: 200, height: 150 }),
      canvasFrame({ id: 'c', name: 'C', x: 520, y: 0, width: 200, height: 150 }),
    ])
  })

  const titleOf = (name: string) =>
    page.$$eval(
      '[data-frame-title]',
      (titles, name) => {
        const box = titles.find((el) => el.textContent?.trim() === name)!.getBoundingClientRect()
        return { x: box.left + 6, y: box.top + box.height / 2 }
      },
      name,
    )

  it('uses the latest positions at activation and the current selection on the shortcut', async () => {
    const play = 'button[aria-label="Present prototype"]'
    await page.focus(play)
    await page.evaluate(() => window.canvasPageHarness.patchFrame('c', { y: -200 }))
    await nextFrames(page)
    expect(await page.$eval(play, (el) => el === document.activeElement)).toBe(true)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-proto-screen="c"]')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-proto-screen]', { hidden: true })
    const b = await titleOf('B')
    await page.mouse.click(b.x, b.y)
    await page.waitForSelector('[aria-label="X position"]')
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.down(mod)
    await page.keyboard.down('Alt')
    await page.keyboard.press('Enter')
    await page.keyboard.up('Alt')
    await page.keyboard.up(mod)
    await page.waitForSelector('[data-proto-screen="b"]')
  })

  it('presents the latest start through the phone actions sheet', async () => {
    page = await pages.open()
    await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true })
    await openCanvasPage(page, [
      canvasFrame({ id: 'a', name: 'A', x: 0, y: 0, width: 200, height: 150 }),
      canvasFrame({ id: 'b', name: 'B', x: 260, y: 0, width: 200, height: 150 }),
    ])
    await page.evaluate(() => window.canvasPageHarness.patchFrame('b', { y: -200 }))
    const actions = 'button[aria-label="Canvas actions"]'
    await page.waitForSelector(actions, { visible: true })
    await nextFrames(page)
    await page.tap(actions)
    const row = await page.waitForSelector('button::-p-text(Present the prototype)')
    /* tap() measures the row and then touches that point, so while the sheet still slides up the touch
       lands on the row below, Settings, and leaves the canvas */
    await page.$eval('[data-slot="sheet-content"]', async (sheet) => {
      await Promise.all(sheet.getAnimations().map((slide) => slide.finished))
    })
    await row!.tap()
    await page.waitForSelector('[data-proto-screen="b"]')
  })

  it('keeps Play stable on task updates and disables it when the last visible frame disappears', async () => {
    const play = 'button[aria-label="Present prototype"]'
    await page.waitForSelector(play + ':enabled')
    await nextFrames(page)
    await resetRenderCounts(page)
    // Count only sorts of the three fixture frames during synchronous store
    // notifications. React can skip rendering even when a selector sorted.
    const sorts = await page.evaluate(() => {
      const original = Array.prototype.sort
      let count = 0
      Array.prototype.sort = function (compare) {
        if (this.length === 3 && this.every((f) => f?.canvasId === 'c')) count++
        return original.call(this, compare)
      }
      try {
        for (let i = 0; i < 20; i++) window.canvasPageHarness.setTasks([])
        return count
      } finally {
        Array.prototype.sort = original
      }
    })
    expect(sorts).toBe(0)
    await nextFrames(page)
    expect(await renderCount(page, 'CanvasPage')).toBe(0)
    await page.evaluate(() => {
      for (const id of ['a', 'b', 'c']) window.canvasPageHarness.patchFrame(id, { hidden: true })
    })
    await page.waitForSelector(play + ':disabled')
    await page.evaluate(() => window.canvasPageHarness.patchFrame('b', { hidden: false }))
    await page.waitForSelector(play + ':enabled')
  })

  it('outlines a hidden frame picked in Layers until another row is selected', async () => {
    await page.evaluate(() => window.canvasPageHarness.patchFrame('c', { hidden: true }))
    await page.waitForSelector('iframe[title="C"]', { hidden: true })
    const rows = await page.$$('[role="treeitem"]')
    await rows[0]!.click()
    await page.waitForSelector('.stage .outline-dashed')
    expect(await page.$eval('.stage .outline-dashed', (el) => el.parentElement?.textContent)).toContain('C')
    await rows[1]!.click()
    await page.waitForSelector('.stage .outline-dashed', { hidden: true })
  })
})
