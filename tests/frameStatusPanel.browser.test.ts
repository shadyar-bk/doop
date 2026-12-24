import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { DEFAULT_FRAME_STATUSES, reopenedRecord, statusRecord } from '../shared/frameStatuses'
import { findBrowserPath } from '../server/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

const pages = [
  { id: 'first', name: 'Shop' },
  { id: 'second', name: 'Checkout' },
]
const statuses = [...DEFAULT_FRAME_STATUSES, { ...DEFAULT_FRAME_STATUSES[1]!, id: 'copy', name: 'Copy review' }]
const setter = { user: { id: 'u', name: 'Editor' }, at: 10, frameUpdatedAt: 9 }
const copy = statusRecord(statuses[4]!, statuses, setter)!
const approved = statusRecord(statuses[2]!, statuses, setter)!
const board = canvasFrame({ id: 'cart', name: 'Cart', x: 0, y: 0, width: 320, height: 400 })
const frames = [
  { ...board, approval: copy },
  { ...board, id: 'pay', name: 'Payment', pageId: 'second', x: 8000, approval: reopenedRecord(approved) },
  { ...board, id: 'finish', name: 'Receipt', pageId: 'second' },
]
const panel = 'section[aria-label="Frame statuses"]'
const filter = '[aria-label="Filter by status"]'
const apply = panel + ' [aria-label^="Set status"]'
const boxes = panel + ' input'
const results = panel + ' li button'

describe.skipIf(!findBrowserPath())('Frame statuses across pages', { timeout: 30_000 }, () => {
  const browser = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await browser.open()
    /* The file shares one browser context, including language and panel preferences. */
    await page.evaluateOnNewDocument(() => {
      if (window !== window.top) return
      localStorage.removeItem('doop-locale')
      localStorage.removeItem('doop:canvas-panel-widths')
    })
    page.setDefaultTimeout(5000)
    await page.setViewport({ width: 1400, height: 900 })
  })
  async function open(approver = true, seed = frames) {
    await openCanvasPage(page, seed, '', { pages, frameStatuses: statuses, approver })
    await page.focus('[aria-label="Agents panel"] [role="tab"][aria-label^="Frame statuses · Review"]')
    await page.keyboard.press('Enter')
    await page.waitForSelector(filter)
  }
  const labels = () => page.$$eval(results, (nodes) => nodes.map((node) => node.textContent))
  async function choose(control: string, label: string) {
    await page.click(control)
    await page.waitForSelector('[role="option"]')
    const options = await page.$$('[role="option"]')
    const names = await Promise.all(options.map((option) => option.evaluate((el) => el.textContent)))
    expect(names).toContain(label)
    await options[names.indexOf(label)]!.click()
    await page.waitForSelector('[role="listbox"]', { hidden: true })
  }

  it('filters by category and status, and visits a changed frame by keyboard', async () => {
    await open()
    expect(await labels()).toEqual([
      expect.stringContaining('CartShopCopy reviewSet by Editor'),
      expect.stringContaining('PaymentCheckoutReady for reviewChanged since approvalPreviously approved by Editor'),
    ])
    await choose(filter, 'Copy review1')
    expect(await labels()).toEqual([expect.stringContaining('Cart')])
    await choose(filter, 'Draft1')
    expect(await labels()).toEqual(['ReceiptCheckoutDraft'])
    await choose(filter, 'Changed since approval1')
    /* The menu returns focus to its trigger after closing. Let that finish before moving to the result. */
    await page.waitForSelector(filter + ':focus')
    await page.focus(results)
    await page.keyboard.press('Enter')
    await page.waitForSelector(panel + ' [aria-current="true"]')
    await page.waitForFunction(() => {
      const box = document.querySelector('[data-frame-selection]')?.getBoundingClientRect()
      return (
        location.search.includes('page=second') &&
        box &&
        box.left > 0 &&
        box.right < innerWidth &&
        box.top > 0 &&
        box.bottom < innerHeight
      )
    })
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="toolbar"] [aria-label="Frame statuses · Review 2"]:focus')
    expect(await page.$('[data-frame-selection]')).toBeTruthy()
    await page.keyboard.press('Enter')
    await page.waitForSelector(filter + ':focus')
  })

  it('sends the checked revisions through the status API singly and across pages', async () => {
    await open()
    const writes: string[] = []
    await page.exposeFunction('writeStatus', (id: string, statusId: string, updatedAt: number) => {
      writes.push([id, statusId, updatedAt].join(':'))
      return {
        updatedAt: updatedAt + 1,
        approval: statusRecord(
          statuses.find((s) => s.id === statusId)!,
          statuses,
          setter,
        ),
      }
    })
    await page.evaluate(() => {
      const send = window.fetch
      window.fetch = async (input, init) => {
        const match = /\/frames\/(.+)\/approval$/.exec(String(input))
        if (!match || init?.method !== 'PUT') return send(input, init)
        const body = JSON.parse(String(init.body))
        const api = window as unknown as {
          writeStatus: (id: string, statusId: string, updatedAt: number) => Promise<unknown>
        }
        return Response.json(await api.writeStatus(match[1]!, body.statusId, body.expectedUpdatedAt))
      }
    })
    await page.focus(boxes)
    await page.keyboard.press('Space')
    await choose(apply, 'Approved')
    await page.waitForSelector(apply, { hidden: true })
    await page.waitForSelector(filter + ':focus')
    expect(writes).toEqual(['cart:approved:0'])
    expect(await labels()).toHaveLength(1)
    await choose(filter, 'All frames3')
    await page.click(panel + ' li:first-child label')
    await page.click(panel + ' li:last-child label')
    await choose(apply, 'Implemented')
    await page.waitForSelector(apply, { hidden: true })
    expect(writes).toEqual(['cart:approved:0', 'cart:done:1', 'pay:done:0'])
    await choose(filter, 'Review0')
    expect(await page.$eval(panel, (el) => el.textContent)).toContain('No frames match this filter.')
  })

  it('updates live, dropping checks on edited frames, even on a different page', async () => {
    await open()
    await page.click(panel + ' li:last-child label')
    await page.waitForSelector(apply)
    await page.evaluate((approval) => window.canvasPageHarness.patchFrame('pay', { approval, updatedAt: 1 }), copy)
    await page.waitForSelector(apply, { hidden: true })
    await page.evaluate((approval) => window.canvasPageHarness.patchFrame('pay', { approval, updatedAt: 2 }), approved)
    await page.waitForFunction(() => document.body.innerText.includes('1 in review'))
    await page.evaluate(
      (approval) => window.canvasPageHarness.patchFrame('pay', { approval, html: '<p>New</p>', updatedAt: 3 }),
      reopenedRecord(approved),
    )
    await page.waitForFunction(() => document.body.innerText.includes('2 in review'))
    expect((await labels())[1]).toContain('Changed since approval')
  })

  it('keeps navigation and filtering but removes writes for a non-approver', async () => {
    await open(false)
    expect(await page.$(boxes)).toBeNull()
    expect(await page.$(apply)).toBeNull()
    await choose(filter, 'Done0')
    expect(await labels()).toEqual([])
  })

  it('keeps Layers visible and updates the right shortcut while a viewer has Review closed', async () => {
    await openCanvasPage(page, frames, '', { pages, frameStatuses: statuses, role: 'view' })
    const review = '[aria-label="Frame statuses · Review 2"]'
    expect(await page.$$('[role="tab"]' + review)).toHaveLength(1)
    await page.click('[aria-label="Agents panel"] ' + review)
    await page.waitForSelector(filter)
    expect(await page.$(boxes)).toBeNull()
    expect(await page.$('[data-slot="pages-panel"]')).toBeTruthy()
    expect(await page.$('[role="tree"] [data-status="copy"]')).toBeTruthy()
    await page.focus(filter)
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-review-shortcut]:focus')
    await page.evaluate((approval) => window.canvasPageHarness.patchFrame('pay', { approval, updatedAt: 1 }), approved)
    await page.waitForSelector('[data-review-shortcut][aria-label="Frame statuses · Review 1"]:focus')
    await page.keyboard.press('Enter')
    await page.waitForSelector(filter + ':focus')
    expect(await labels()).toEqual([expect.stringContaining('Cart')])
    await choose(filter, 'Draft1')
    expect(await labels()).toEqual(['ReceiptCheckoutDraft'])
  })

  it('dismisses the narrow Review sheet when a result is opened', async () => {
    await page.setViewport({ width: 390, height: 844 })
    await openCanvasPage(page, frames, '', { pages, frameStatuses: statuses })
    await page.locator('[aria-label="Frame statuses · Review 2"]').click()
    await page.waitForSelector(filter)
    expect(await page.$eval(panel, (el) => el.scrollWidth <= el.clientWidth && el.clientWidth <= innerWidth)).toBe(true)
    await page.click(panel + ' li:last-child button')
    await page.waitForSelector(panel, { hidden: true })
    await page.waitForSelector('[data-frame-selection]')
    expect(new URL(page.url()).searchParams.get('page')).toBe('second')
  })

  it('keeps the batch count visible with longer labels at minimum panel width', async () => {
    await page.evaluateOnNewDocument(() => {
      if (window !== window.top) return
      localStorage.setItem('doop-locale', 'ru')
      localStorage.setItem('doop:canvas-panel-widths', JSON.stringify({ layers: 220, agents: 260 }))
    })
    await openCanvasPage(page, frames, '', { pages, frameStatuses: statuses })
    await page.click('[aria-label="Панель агентов"] [aria-label^="Статусы фреймов"]')
    await page.click('section[aria-label="Статусы фреймов"] li label')
    const picker = '[aria-label="Задать статус"]'
    await page.waitForSelector(picker)
    expect(
      await page.$eval(picker, (control) => {
        const label = control.querySelector('span')!
        const row = control.parentElement!
        return (
          label.textContent.includes('(1)') &&
          label.scrollWidth <= label.clientWidth &&
          row.scrollWidth <= row.clientWidth
        )
      }),
    ).toBe(true)
  })

  it('bounds mounted rows on a thousand-frame canvas', async () => {
    await open(true, [frames[0]!, ...Array.from({ length: 999 }, (_, i) => ({ ...frames[1]!, id: 'f' + i }))])
    expect(await labels()).toHaveLength(40)
    await page.click(panel + ' [aria-label="Next page"]')
    expect(await page.$eval(panel, (el) => el.textContent)).toContain('41–80 / 1000')
  })
})
