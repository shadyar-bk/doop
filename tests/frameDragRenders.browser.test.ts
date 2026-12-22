import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { nextFrames, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

/* a drag replaces the canvas in the store on every step: the editor page reads
   none of it that a move changes, and the Layers rail shows no frame's box
   (.context/CODESTYLE.md#react-and-the-store), so neither draws again while
   the Inspector, which shows the box, follows the frame */
describe.skipIf(!findBrowserPath())('the editor page and the Layers rail on a frame drag', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await countRenders(page, {
      /* the image picker's input, which the page holds a ref to */
      CanvasPage: 'input[accept="image/*,.svg,.pdf,application/pdf"]',
      /* the rail's first row: the frame in front, not the one dragged */
      LayersRow: '[role="treeitem"]',
    })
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
  const inspectorX = () => page.$eval('[aria-label="X position"]', (el) => Number((el as HTMLInputElement).value))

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

  it('renders neither while a frame moves, and the Inspector follows it', async () => {
    /* a click on the frame's name selects it and opens the Inspector */
    const at = await titleOf('B')
    await page.mouse.click(at.x, at.y)
    await page.waitForSelector('[aria-label="X position"]')
    expect(await inspectorX()).toBe(260)
    await nextFrames(page)
    await resetRenderCounts(page)

    await page.mouse.down()
    for (let step = 1; step <= 5; step++) {
      await page.mouse.move(at.x + step * 20, at.y + step * 10)
      await nextFrames(page)
    }
    expect((await titleOf('B')).x).toBeGreaterThan(at.x)
    expect(await inspectorX()).toBeGreaterThan(260)
    expect(await renderCount(page, 'CanvasPage')).toBe(0)
    expect(await renderCount(page, 'LayersRow')).toBe(0)
    await page.mouse.up()

    /* the count does see a render: selecting the row's frame is one */
    await page.click('[role="treeitem"]')
    await page.waitForFunction(() => (window.renderCounts.LayersRow ?? 0) > 0)
  })
})
