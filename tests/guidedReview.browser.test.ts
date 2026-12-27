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
          return Response.json({
            ...JSON.parse(String(init?.body)),
            canvasId: 'c',
            frameId: 'landing',
            id: 'pin',
            from: 'Tester',
            fromUserId: 'u',
            authorKind: 'user',
            at: 1,
          })
        }
        if (path.endsWith('/pin/inbox')) {
          const recipient = { kind: 'Codex', label: 'Design', id: 'selected' }
          if (!JSON.parse(String(init?.body)).recipient) return Response.json({ choices: [recipient], version: '1' })
          return Response.json({
            ...JSON.parse(document.body.dataset.post!),
            canvasId: 'c',
            frameId: 'landing',
            id: 'pin',
            from: 'Tester',
            fromUserId: 'u',
            authorKind: 'user',
            at: 1,
            inbox: { recipient, state: 'assigned', generation: '1' },
          })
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
      await page.type('[role=dialog] textarea', '@Codex Please keep this wording')
      await page.focus('[role=dialog] textarea')
      await page.keyboard.down('Control')
      await page.keyboard.press('Enter')
      await page.keyboard.up('Control')
      await page.waitForFunction(() => !!document.body.dataset.post)
      expect(JSON.parse(await page.evaluate(() => document.body.dataset.post!))).toMatchObject({
        text: '@Codex Please keep this wording',
        elementId: 'subtitle',
      })
      await click('Choose chat')
      await click('Assign')
      await page.waitForFunction(() => document.querySelector('[role=dialog]')?.textContent?.includes('Pending'))
    }
    await click('Wipe')
    await page.waitForSelector('[aria-label="Reveal previous version"]')
    const boxes = await page.$$eval('[data-review-focus]', (els) => els.map((el) => el.getBoundingClientRect().top))
    expect(boxes).toHaveLength(2)
    if (kind === 'move') expect(boxes[1]! - boxes[0]!).toBeGreaterThan(75)
    if (kind === 'anchor') expect(await page.$eval('[role=dialog]', (el) => el.textContent)).toContain('comment anchor')
    if (kind === 'progress') {
      const slider = await page.$('[aria-label="Reveal previous version"]')
      await slider!.focus()
      await page.keyboard.press('ArrowRight')
      expect(await slider!.evaluate((e) => (e as HTMLInputElement).value)).toBe('51')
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
    if (kind === 'progress') {
      await page.setViewport({ width: width === 402 ? 1440 : 402, height: 760 })
      await page.waitForFunction(() => {
        const left = document.querySelector('iframe[title="Last approval"]')!.parentElement!.getBoundingClientRect()
        const right = document.querySelector('iframe[title="Current version"]')!.parentElement!.getBoundingClientRect()
        return (
          document.querySelectorAll('[data-review-focus]').length === 2 &&
          (innerWidth < 640 ? right.top > left.bottom : right.left > left.right) &&
          Array.from(document.querySelectorAll('[data-review-focus]')).every((el) => {
            const b = el.getBoundingClientRect(),
              p = el.parentElement!.getBoundingClientRect()
            return b.top > p.top && b.bottom < p.bottom
          })
        )
      })
    }
    expect(await page.$$eval('[role=dialog][data-state=open]', (ds) => ds.length)).toBe(1)
    await click('Back to canvas')
    await page.waitForSelector('iframe[title="Current version"]', { hidden: true })
  })
  it.each(
    [402, 1440].flatMap((width) =>
      [
        'same',
        'missing',
        'stamp',
        'hiddenLink',
        'outside',
        'clipped',
        'metadata',
        'size',
        'equalBytes',
        'stale',
        'partial',
        'lateImage',
        'lateFont',
      ].map((kind) => ({ width, kind })),
    ),
  )('classifies $kind at $width px', async ({ width, kind }) => {
    const page = await browser.open()
    await page.setViewport({ width, height: 900 })
    const link = kind === 'hiddenLink'
    const late = kind.startsWith('late')
    const css =
      kind === 'partial'
        ? 'display:block;height:1800px'
        : kind === 'outside'
          ? 'position:absolute;top:4900px'
          : kind === 'clipped'
            ? 'position:absolute;top:200px'
            : link
              ? 'display:none'
              : ''
    const html = late
      ? '<style>b{display:block;height:24px;background:red}</style><div style="height:2900px"></div><div style="overflow:hidden;height:80px"><img style="display:block;width:100px;height:100px"><b>Play</b></div>'
      : '<div style="height:2900px"></div><div style="position:relative;height:70px;overflow:hidden"><a style="' +
        css +
        '" href="/old">Play</a></div>'
    const next = late
      ? html.replace('background:red', 'background:tan')
      : kind === 'metadata'
        ? html.replace('<a ', '<a data-note="updated" ')
        : kind === 'stamp'
          ? html.replace('<a ', '<a data-doop-id="abc123" ')
          : ['same', 'size', 'missing', 'stale'].includes(kind)
            ? html
            : link
              ? html.replace('/old', '/new')
              : html.replace('Play', 'Stop')
    const frame = {
      ...canvasFrame({ id: 'landing', name: 'Landing', x: 0, y: 0, width: 402, height: 4569 }),
      html: next,
      approval: reopenedRecord(
        statusRecord(DEFAULT_FRAME_STATUSES[2]!, DEFAULT_FRAME_STATUSES, {
          user: { id: 'u', name: 'Sam' },
          at: 4,
          frameUpdatedAt: 3,
        })!,
      ),
    }
    await page.evaluateOnNewDocument(
      ({ html, kind }) => {
        const fetch = window.fetch.bind(window)
        let reads = 0
        window.fetch = async (input, init) => {
          if (String(input).endsWith('/landing/approval')) {
            if (init?.method === 'PUT') document.body.dataset.approved = 'yes'
            return Response.json({
              updatedAt: kind === 'stale' && reads++ === 0 ? 9 : 0,
              snapshot:
                kind === 'missing'
                  ? null
                  : { html, width: 402, height: kind === 'size' ? 4500 : 4569, approvedAt: 4, approvedBy: 'Sam' },
            })
          }
          return fetch(input, init)
        }
      },
      { html, kind },
    )
    await openCanvasPage(page, [frame])
    await page.waitForSelector('[aria-label="Review Landing"]')
    await page.$eval('[aria-label="Review Landing"]', (e) => (e as HTMLElement).click())
    if (kind === 'stale') {
      await page.waitForFunction(() => document.querySelector('[role=dialog]')?.textContent?.includes('Try again'))
      await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'))
          .find((b) => b.textContent === 'Try again')!
          .click(),
      )
    }
    await page.waitForSelector('[role=dialog] section')
    await page.evaluate(async () => {
      await Promise.all(document.getAnimations().map((a) => a.finished))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    if (late) {
      await page.waitForFunction(() =>
        document.querySelector('[role=dialog]')?.textContent?.includes('No visible target'),
      )
      await page.evaluate(async (kind) => {
        for (const f of document.querySelectorAll<HTMLIFrameElement>('[role=dialog] iframe')) {
          const doc = f.contentDocument!
          const img = doc.querySelector('img')!
          img.style.height = 'auto'
          if (kind === 'lateImage')
            img.src =
              'data:image/svg+xml,' +
              encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="10"/>')
          else doc.fonts.dispatchEvent(new Event('loadingdone'))
        }
      }, kind)
      await page.waitForFunction(() => document.querySelectorAll('[data-review-focus]').length === 2, { timeout: 3000 })
    }
    if (kind === 'partial' || late) {
      const boxes = await page.$$eval('[data-review-focus]', (els) =>
        els.map((e) => {
          const b = e.getBoundingClientRect(),
            pane = e.parentElement!.getBoundingClientRect()
          return b.height < 110 && b.top >= pane.top && b.bottom <= pane.bottom
        }),
      )
      expect(boxes).toEqual([true, true])
      return
    }

    const result = await page.$eval('[role=dialog]', (d) => ({
      text: d.textContent,
      focus: d.querySelectorAll('[data-review-focus]').length,
      frames: d.querySelectorAll('iframe').length,
      approved: document.body.dataset.approved,
    }))
    expect(result.approved).toBeUndefined()
    expect(result.frames).toBe(kind === 'missing' ? 1 : 2)
    if (['same', 'stamp', 'stale', 'missing'].includes(kind)) {
      expect(result.text).not.toContain('Change 1 of 1')
      expect(result.text).toContain(kind === 'missing' ? 'No exact approval' : 'No design changes')
      expect(result.focus).toBe(0)
      await page.keyboard.press('Escape')
      await page.waitForSelector('[role=dialog]', { hidden: true, timeout: 2000 })
    } else if (kind === 'size') expect(result.text).toContain('Frame size')
    else if (kind === 'equalBytes') {
      expect(next.length).toBe(html.length)
      expect(result.text).toContain('Play')
      expect(result.text).toContain('Stop')
      expect(result.focus).toBe(2)
    } else {
      expect(result.focus).toBe(0)
      expect(result.text).toContain('No visible target')
      if (link) expect(result.text).toContain('/new')
    }
  })
})
