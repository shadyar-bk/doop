import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { searchFrameHtml, type FrameSearchResult, type SearchedFrame } from '../server/frameSearch.ts'

/** search_frames: which frames hold a text or a pattern, bounded in what it reads back and in how long it matches. */

const frame = (id: string, html: string): SearchedFrame => ({ id, name: `Frame ${id}`, pageId: 'page-1', html })

const FRAMES = [
  frame('a', '<h1 style="color:#0177D3;font-size:32px">Pricing</h1><p style="color:var(--ink)">From $9 (a month)</p>'),
  frame('b', '<p style="color:var(--ink);font-size:var(--text-body)">Nothing raw here</p>'),
  frame('c', '<button style="background:#0177d3;color:#fff;font-size: 14px">Buy</button>'),
]

const found = (find: { query?: string; pattern?: string }, limit?: number, frames = FRAMES): FrameSearchResult => {
  const search = searchFrameHtml(frames, find, limit)
  if (!search.ok) throw new Error(search.error)
  return search.result
}

describe('searchFrameHtml', () => {
  it('finds a text whatever its case, and reads its special characters as text', () => {
    expect(found({ query: '#0177d3' })).toEqual({
      searched: 3,
      matched: 2,
      matchCount: 2,
      frames: [
        {
          id: 'a',
          name: 'Frame a',
          pageId: 'page-1',
          count: 1,
          matches: [
            {
              index: 17,
              match: '#0177D3',
              context: '<h1 style="color:#0177D3;font-size:32px">Pricing</h1><p style="c…',
            },
          ],
        },
        {
          id: 'c',
          name: 'Frame c',
          pageId: 'page-1',
          count: 1,
          matches: [{ index: 26, match: '#0177d3', context: expect.stringContaining('background:#0177d3;color:#fff') }],
        },
      ],
    })
    expect(found({ query: '$9 (a month)' }).frames.map((hit) => hit.id)).toEqual(['a'])
    expect(found({ query: '.' }).matched).toBe(0)
  })

  it('finds a pattern: raw hex colors, pixel font sizes', () => {
    const colors = found({ pattern: '#[0-9a-f]{3,8}\\b' })
    expect(colors.frames.map((hit) => [hit.id, hit.matches?.map((match) => match.match)])).toEqual([
      ['a', ['#0177D3']],
      ['c', ['#0177d3', '#fff']],
    ])
    expect(colors).toMatchObject({ searched: 3, matched: 2, matchCount: 3 })
    const sizes = found({ pattern: 'font-size:\\s*\\d+px' })
    expect(sizes.frames.flatMap((hit) => hit.matches?.map((match) => match.match))).toEqual([
      'font-size:32px',
      'font-size: 14px',
    ])
  })

  it('counts every match and shows the first few of a frame', () => {
    const [hit] = found({ query: 'row' }, 2, [frame('long', '<li>row</li>'.repeat(40))]).frames
    expect(hit).toMatchObject({ count: 40 })
    expect(hit!.matches?.map((match) => match.index)).toEqual([4, 16])
    /* an empty match is no match */
    expect(found({ pattern: 'q*' }).matched).toBe(0)
  })

  it('cuts a long match and what it shows either side of it', () => {
    const [hit] = found({ pattern: 'a+' }, 1, [
      frame('long', `${'b'.repeat(100)}${'a'.repeat(300)}${'c'.repeat(100)}`),
    ]).frames
    const [match] = hit!.matches!
    expect(match!.match).toBe('a'.repeat(120))
    expect(match!.context).toBe(`…${'b'.repeat(40)}${'a'.repeat(160)}…`)
  })

  it('lists fifty frames and shows a hundred matches, and says what it left out', () => {
    const many = Array.from({ length: 60 }, (_, i) => frame(`f${i}`, '<b>hit</b> <i>hit</i> <u>hit</u>'))
    const wide = found({ query: 'hit' }, 5, many)
    expect(wide).toMatchObject({ searched: 60, matched: 60, matchCount: 180 })
    expect(wide.frames).toHaveLength(50)
    expect(wide.frames.flatMap((hit) => hit.matches ?? [])).toHaveLength(100)
    expect(wide.frames.at(-1)).toEqual({ id: 'f49', name: 'Frame f49', pageId: 'page-1', count: 3 })
    expect(wide.note).toBe('frames lists the first 50 of the 60 that match: search one page with page_id for the rest.')
    expect(found({ query: 'hit' }, 5, many.slice(0, 40)).note).toBe(
      "Only the first 100 matches are shown: count is each frame's full number.",
    )
    expect(found({ query: 'hit' }, 5, many.slice(0, 3)).note).toBeUndefined()
  })

  it('refuses a search that names both or neither, and a pattern that is no regular expression', () => {
    const both = 'pass query (a text) or pattern (a regular expression), one of the two'
    expect(searchFrameHtml(FRAMES, {})).toEqual({ ok: false, error: both })
    expect(searchFrameHtml(FRAMES, { query: 'a', pattern: 'a' })).toEqual({ ok: false, error: both })
    expect(searchFrameHtml(FRAMES, { pattern: '(' })).toEqual({
      ok: false,
      error: expect.stringMatching(/^pattern is not a regular expression: /),
    })
  })

  it.each([5, 249, 250, 251])('checks the shared budget before the second frame at %i ms', (elapsed) => {
    const run = vi.spyOn(vm.Script.prototype, 'runInContext')
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (run.mock.calls.length ? elapsed : 0))
    try {
      const search = searchFrameHtml([frame('a', 'hit'), frame('b', 'hit')], { query: 'hit' })
      if (elapsed < 250) {
        expect(run).toHaveBeenCalledTimes(2)
        expect(search).toMatchObject({ ok: true, result: { matched: 2, matchCount: 2 } })
      } else {
        expect(run).toHaveBeenCalledTimes(1)
        expect(search).toEqual({ ok: false, error: expect.stringContaining('more than 250 ms') })
      }
    } finally {
      clock.mockRestore()
      run.mockRestore()
    }
  })

  it('stops a pattern that backtracks without end', () => {
    const started = performance.now()
    const search = searchFrameHtml([frame('slow', `${'a'.repeat(64)}!`)], { pattern: '(a+)+$' })
    expect(search).toEqual({
      ok: false,
      error: expect.stringMatching(/^the search was stopped: it took more than 250 ms/),
    })
    expect(performance.now() - started).toBeLessThan(2000)
  })
})
