import { describe, it, expect } from 'vitest'
import { DEFAULT_FRAME_STATUSES, statusRecord, reopenedRecord } from '../shared/frameStatuses'
import { findBrowserPath } from '../server/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

describe.skipIf(!findBrowserPath())('Guided canvas review', { timeout: 30000 }, () => {
  const browser = pagePerTest()
  it.each([1440, 402])('focuses a deep change, posts to its element and wipes at %i px', async (width) => {
    const page = await browser.open()
    await page.setViewport({ width, height: 900 })
    const html =
      '<body style="background:#171717;color:white;font:20px sans-serif"><div style="height:2900px"></div><p data-doop-id="subtitle">Subtitles</p></body>'
    const frame = {
      ...canvasFrame({ id: 'landing', name: 'Landing', x: 0, y: 0, width: 402, height: 4569 }),
      html: html.replace('Subtitles', 'Subtitles available'),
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
    await page.waitForSelector('[role=dialog] mark')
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
    await page.waitForFunction(() => document.querySelector('[role=dialog]')?.textContent?.includes('Focus'))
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
    await click('Wipe')
    await page.waitForSelector('[aria-label="Reveal previous version"]')
    await click('Side by side')
    await click('Fit frame')
    await page.waitForFunction(() => !document.querySelector('[role=dialog]')?.textContent?.includes('135%'))
    await click('Focus')
    await click('Back to canvas')
    await page.waitForSelector('[role=dialog]', { hidden: true })
  })
})
