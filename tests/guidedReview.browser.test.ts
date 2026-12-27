import { describe, it, expect } from 'vitest'
import { DEFAULT_FRAME_STATUSES, statusRecord, reopenedRecord } from '../shared/frameStatuses'
import { findBrowserPath } from '../server/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

describe.skipIf(!findBrowserPath())('Guided canvas review', { timeout: 30000 }, () => {
  const browser = pagePerTest()
  it.each(
    [1440, 402].flatMap((width) =>
      [
        'text',
        'stylesheet',
        'pseudo',
        'border',
        'move',
        'anchor',
        'font',
        'hidden',
        'progress',
        'unused',
        'hiddenText',
        'uppercase',
      ].map((kind) => ({ width, kind })),
    ),
  )('focuses $kind at $width px', async ({ width, kind }) => {
    const page = await browser.open()
    await page.setViewport({ width, height: 900 })
    const rules: Record<string, string> = {
      hiddenText: 'p{display:none}',
      uppercase: 'p{text-transform:none}',
      pseudo: 'p::after{content:"x";background:green}',
      move: 'p{position:relative;top:10px}',
      border: 'p{border:2px solid red}',
      font: 'p{font-family:serif}',
      hidden: 'div{visibility:hidden;color:green}p{background:green}',
      stylesheet: 'p{background:green}',
      progress: '[data-slot=progress-indicator]{width:25%;height:6px;overflow:hidden;background:red}',
      unused: '.not-present{color:green}',
    }
    const rule = rules[kind] ?? ''
    const html =
      '<style>' +
      rule +
      '</style><body style="background:#171717;color:white;font:20px sans-serif"><div style="height:2900px"></div><p data-slot="progress-indicator" data-doop-id="subtitle">Subtitles</p></body>'
    const frame = {
      ...canvasFrame({ id: 'landing', name: 'Landing', x: 0, y: 0, width: 402, height: 4569 }),
      html:
        kind === 'text' || kind === 'hiddenText'
          ? html.replace('Subtitles', 'Subtitles available')
          : kind === 'anchor'
            ? html.replace(' data-doop-id="subtitle"', '')
            : html
                .replaceAll('green', 'blue')
                .replace('transform:none', 'transform:uppercase')
                .replace('width:25%', 'width:65%')
                .replace('family:serif', 'family:monospace')
                .replace('2px solid', '4px solid')
                .replace('top:10px', 'top:120px'),
      approval: reopenedRecord(
        statusRecord(DEFAULT_FRAME_STATUSES[2]!, DEFAULT_FRAME_STATUSES, {
          user: { id: 'u', name: 'Sam' },
          at: 4,
          frameUpdatedAt: 3,
        })!,
      ),
    }
    await page.evaluateOnNewDocument((html) => {
      const original = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const path = String(input)
        if (path.endsWith('/people')) return Response.json([])
        if (path.endsWith('/landing/approval'))
          return Response.json({
            updatedAt: 0,
            snapshot: { html, width: 402, height: 4569, approvedAt: 4, approvedBy: 'Sam' },
          })
        if (path.endsWith('/landing/comments')) {
          document.body.dataset.post = String(init?.body)
          return Response.json({})
        }
        return original(input, init)
      }
    }, html)
    await openCanvasPage(page, [frame])
    await page.waitForSelector('[aria-label="Review Landing"]')
    await page.$eval('[aria-label="Review Landing"]', (el) => (el as HTMLElement).click())
    if (kind === 'unused' || kind === 'hiddenText') {
      await page.waitForFunction(() =>
        document.querySelector('[role=dialog]')?.textContent?.includes('No visible target'),
      )
      expect(await page.$('[data-review-focus]')).toBeNull()
      return
    }
    await page.waitForSelector('[data-review-focus]')
    if (kind === 'progress') {
      const widths = await page.$$eval('[data-review-focus]', (els) => els.map((e) => e.getBoundingClientRect().width))
      expect(widths[1]!).toBeGreaterThan(widths[0]! * 2)
    }
    if (kind === 'text') await page.waitForSelector('[role=dialog] mark')
    const click = async (text: string) => {
      await page.waitForFunction(
        (t) => [...document.querySelectorAll('[role=dialog] button')].some((el) => el.textContent?.trim() === t),
        {},
        text,
      )
      await page.evaluate(
        (t) =>
          Array.from(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'))
            .find((el) => el.textContent?.trim() === t)!
            .click(),
        text,
      )
    }
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('[role=dialog] button')).some((b) => b.textContent === 'Focus'),
    )
    expect(
      await page.evaluate(() => {
        const f = document.querySelector<HTMLIFrameElement>('iframe[title="Current version"]')!
        const el = f.contentDocument!.querySelector('p')!
        const rect = f.getBoundingClientRect(),
          box = f.parentElement!.getBoundingClientRect()
        const y = rect.y + (el.getBoundingClientRect().y * rect.width) / 402
        return y >= box.top && y < box.bottom && rect.width >= 300
      }),
    ).toBe(true)
    await page.evaluate(() =>
      Promise.all(
        document
          .querySelector('[role=dialog]')!
          .getAnimations()
          .map((a) => a.finished),
      ),
    )
    if (kind === 'text') {
      await click('Comment')
      await page.type('[role=dialog] textarea', 'Please keep this wording')
      await page.focus('[role=dialog] textarea')
      await page.keyboard.down('Control')
      await page.keyboard.press('Enter')
      await page.keyboard.up('Control')
      await page.waitForFunction(() => !!document.body.dataset.post)
      expect(JSON.parse(await page.evaluate(() => document.body.dataset.post!))).toMatchObject({
        text: 'Please keep this wording',
        elementId: 'subtitle',
      })
    }
    await click('Wipe')
    await page.waitForSelector('[aria-label="Reveal previous version"]')
    const boxes = await page.$$eval('[data-review-focus]', (els) => els.map((el) => el.getBoundingClientRect().top))
    expect(boxes).toHaveLength(2)
    if (kind === 'move') expect(boxes[1]! - boxes[0]!).toBeGreaterThan(75)
    if (kind === 'anchor') expect(await page.$eval('[role=dialog]', (el) => el.textContent)).toContain('comment anchor')
    if (kind === 'progress') {
      const slider = await page.$('[aria-label="Reveal previous version"]')
      const area = await slider!.boundingBox()
      const { x, y, width: w, height: h } = area!
      const top = () => page.$eval('iframe[title="Current version"]', (e) => e.getBoundingClientRect().top)
      const initial = await top()
      await page.mouse.move(x + w / 4, y + h / 2)
      await page.mouse.down()
      await page.mouse.move(x + w / 4, y + h / 2 + 50)
      await page.mouse.up()
      await page.waitForFunction(
        (before) =>
          document.querySelector('iframe[title="Current version"]')!.getBoundingClientRect().top > before + 30,
        {},
        initial,
      )
      await click('Fit frame')
    }
    await click('Side by side')
    if (kind === 'progress')
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('[role=dialog] iframe')).every(
          (el) => el.getBoundingClientRect().height <= el.parentElement!.clientHeight + 1,
        ),
      )
    await click('Fit frame')
    await page.waitForFunction(() => !document.querySelector('[role=dialog]')?.textContent?.includes('135%'))
    await click('Focus')
    await click('Back to canvas')
    await page.waitForSelector('[role=dialog]', { hidden: true })
  })
})
