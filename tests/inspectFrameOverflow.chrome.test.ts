import { describe, expect, it } from 'vitest'
import { findBrowserPath, inspectFrame } from '../server/screenshot.ts'
import { store } from '../server/store.ts'
import type { Frame } from '../shared/types.ts'

/** inspect_frame's `overflow` problems: a child that sticks out of the box that holds it, inside the frame. */

/* the frames' canvas in memory, as the entry point that renders them opens it */
store.init([{ id: 'overflow-canvas', name: 'Overflow', createdAt: 0, updatedAt: 0, frames: [] }])

const frame = (body: string): Frame => ({
  id: 'inspected',
  canvasId: 'overflow-canvas',
  name: 'Screen',
  html: `<!doctype html><html><body style="margin:0;font:16px sans-serif">${body}</body></html>`,
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
})

const PANEL = 'width:200px;margin:20px;padding:16px;border:1px solid #ccc;background:#fff'

const overflows = async (body: string) =>
  (await inspectFrame(frame(body))).problems.filter((problem) => problem.type === 'overflow')

describe.skipIf(!findBrowserPath())('inspectFrame overflow', () => {
  it('reports a field, a highlighted row and an icon that stick out of their panel', async () => {
    const found = await overflows(`
      <div id="panel" style="${PANEL};position:absolute">
        <form><input id="field" style="width:100%;padding:0 12px;border:1px solid #999"></form>
        <div id="row" style="width:222px;background:#def">Selected row</div>
        <div style="display:flex;gap:8px;width:230px">
          <span style="flex:1">Done</span>
          <svg id="check" width="16" height="16"><circle cx="8" cy="8" r="8" /></svg>
        </div>
      </div>`)
    expect(found).toEqual([
      expect.objectContaining({
        selector: '#field',
        other: '#panel',
        detail: '26px past the right edge of the parent content box',
      }),
      expect.objectContaining({ selector: '#row', other: '#panel', text: 'Selected row' }),
      expect.objectContaining({
        selector: '#check',
        other: '#panel',
        detail: expect.stringMatching(/^30px past the right/),
      }),
    ])
    expect(found[0]!.rect).toMatchObject({ x: 37, width: 226 })
  }, 30_000)

  it('reports a long word that runs out of its fixed column, and lines past a fixed height', async () => {
    const found = await overflows(`
      <div id="column" style="width:80px;margin:20px;padding:8px;background:#eee">Supercalifragilisticexpialidocious</div>
      <div id="card" style="width:120px;height:40px;margin:20px;padding:8px;background:#eee">
        <p id="copy" style="margin:0">Four lines of copy in a card that is tall enough for two</p>
      </div>`)
    expect(found).toEqual([
      expect.objectContaining({
        selector: '#column',
        detail: expect.stringMatching(/^its text runs \d+px past the right edge of its own content box$/),
      }),
      expect.objectContaining({
        selector: '#copy',
        other: '#card',
        detail: expect.stringMatching(/^\d+px past the bottom edge of the parent content box$/),
      }),
    ])
    expect(found[0]).not.toHaveProperty('other')
  }, 30_000)

  it('reports once for a wrapper and what it holds', async () => {
    const found = await overflows(`
      <div id="panel" style="${PANEL}">
        <p id="line" style="margin:0;white-space:nowrap">A line that does not wrap and <a id="link" href="#">ends in a link</a></p>
      </div>`)
    expect(found).toEqual([expect.objectContaining({ selector: '#line', other: '#panel' })])
  }, 30_000)

  it('leaves what runs past the frame to off-frame', async () => {
    const { problems } = await inspectFrame(
      frame(`
        <div style="height:300px;padding:20px;box-sizing:border-box;background:#fff">
          <div style="height:200px;background:#def">Above the fold</div>
          <div style="height:200px;background:#fed">Half below the frame</div>
        </div>`),
    )
    expect(problems.map((problem) => problem.type)).toEqual(['off-frame'])
  }, 30_000)

  it('keeps existing problems first and counts every spill past the 30 returned', async () => {
    const rows = '<div style="background:#eee;width:110px;height:4px"></div>'.repeat(32)
    const result = await inspectFrame(
      frame(`<div id="card" style="width:100px;background:white">${rows}</div>
        <input id="off" style="width:410px">`),
      { selectors: ['#card'] },
    )
    expect(result.elements.map((el) => el.selector)).toEqual(['#card'])
    expect(result.problemCount).toBe(33)
    expect(result.problems).toHaveLength(30)
    expect(result.problems[0]).toMatchObject({ type: 'off-frame', selector: '#off' })
    expect(result.problems.slice(1).every((p) => p.type === 'overflow' && p.other === '#card')).toBe(true)
  }, 30_000)

  it('uses the closest visible container, ignoring rounding and hidden or scrolling content', async () => {
    const found = await overflows(`
      <div style="${PANEL}">
        <div id="inner" style="width:100px;box-shadow:0 0 2px black;direction:rtl">
          <div id="wide" style="width:110px;height:8px;background:black"></div>
          <div style="width:102px;height:8px;background:black"></div>
        </div>
        <div style="overflow:scroll"><input style="width:250px"></div>
        <div style="overflow:clip"><input style="width:250px"></div>
        <div style="position:relative;right:-40px"><input style="width:200px"></div>
        <div style="opacity:0"><svg width="260" height="10"></svg></div>
        <svg width="260" height="10" style="opacity:0"></svg>
      </div>`)
    expect(found).toEqual([
      expect.objectContaining({
        selector: '#wide',
        other: '#inner',
        detail: '10px past the left edge of the parent content box',
      }),
    ])
  }, 30_000)

  it('leaves alone what fits and what is placed on purpose', async () => {
    const found = await overflows(`
      <div style="${PANEL};position:relative">
        <h2 style="margin:0;font-size:40px;line-height:1"><span>Tight</span></h2>
        <input style="box-sizing:border-box;width:100%;padding:0 12px">
        <span style="position:absolute;top:-8px;right:-8px;background:#e33">3</span>
        <div style="margin:0 -16px;background:rgb(255, 255, 0)">Full bleed</div>
        <div style="width:230px;background:rgba(0, 0, 0, 0);border:2px solid transparent">No edge of its own</div>
        <div style="width:240px;transform:translateX(-4px);background:#def">Moved</div>
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="position:relative;left:190px;width:40px;height:20px">
        <div style="display:flex;align-items:center;height:4px;margin-top:16px;background:#ccc">
          <div style="width:12px;height:12px;border-radius:50%;background:#06c"></div>
        </div>
      </div>
      <div style="${PANEL};overflow:hidden"><div style="width:300px;background:#def">Cut off by its card</div></div>
      <div style="${PANEL};overflow:auto"><div style="width:300px;background:#def">Scrolls in its card</div></div>
      <div style="width:200px;margin:20px"><div style="width:230px;background:#def">No edge to stick out of</div></div>`)
    expect(found).toEqual([])
  }, 30_000)
})
