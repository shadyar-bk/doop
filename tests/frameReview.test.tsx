// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useReviewQueue, OpenReview } from '../src/lib/frameApproval'
import { FrameApprovalBadge } from '../src/components/FrameApproval'
import { FrameReview } from '../src/components/FrameReview'
import { reviewGroups, highlighted } from '../src/lib/frameReview'
import { reviewRevision } from '../shared/reviewRevision'
import { api } from '../src/lib/api'
import { useStore } from '../src/lib/store'
import { useFrameSaves } from '../src/lib/frameSaves'
import type { Frame } from '../shared/types'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const design = (html: string) => ({ html, width: 800, height: 600 })
const navigation = (suffix: string) =>
  design(
    ['Home', 'Movies', 'TV']
      .map((name, i) =>
        `<button data-doop-on="click" data-doop-action="navigate:${name}${suffix}">${name}</button>`.repeat(
          [12, 10, 9][i]!,
        ),
      )
      .join(''),
  )
it('groups 31 visually identical edits and outlines only their actual controls', () => {
  const before = navigation('Old')
  const after = navigation('New')
  const groups = reviewGroups(before, after)
  expect(groups.map((g) => [g.label, g.links, g.from, g.to])).toEqual([
    ['Home', 12, 'HomeOld', 'HomeNew'],
    ['Movies', 10, 'MoviesOld', 'MoviesNew'],
    ['TV', 9, 'TVOld', 'TVNew'],
  ])
  const doc = new DOMParser().parseFromString(after.html, 'text/html')
  expect([...doc.querySelectorAll(groups[0]!.after.join(','))].map((el) => el.textContent)).toEqual(
    Array(12).fill('Home'),
  )
  expect(highlighted(before.html, groups[0]!.before, true)).toContain('#f58a43')
  expect(highlighted(after.html, groups[0]!.after, false)).toContain('#0177d3')
})
it('separates missing and new controls, hrefs, multiple triggers and shared visual changes', () => {
  const old = design(
    `<style data-doop-tokens>body{color:red}</style><a id="gone" href="/old">One</a><a id="kept" href="/a">Link</a><div data-doop-interactions='[{"on":"click","action":"navigate:one"},{"on":"hover","action":"overlay:two"}]'></div>`,
  )
  const next = {
    ...design(
      old.html
        .replace('red', 'blue')
        .replace('gone', 'new')
        .replace('One', 'Two')
        .replace('/a"', '/b"')
        .replace('navigate:one', 'navigate:three'),
    ),
    width: 900,
  }
  const groups = reviewGroups(old, next)
  expect(groups.filter((g) => g.links).map((g) => [g.from, g.to])).toEqual([
    ['/old', undefined],
    ['/a', '/b'],
    ['one', 'three'],
    [undefined, '/old'],
  ])
  expect(groups.map((g) => g.label)).toEqual(
    expect.arrayContaining(['Shared styles changed', 'Frame size', 'Text changed']),
  )
  expect(reviewGroups(null, next)).toEqual([])
})

it('ignores shifted links after insertion but catches swapped destinations', () => {
  const a = '<a href="/a">More</a>'
  const b = '<a href="/b">More</a>'
  const before = design(a + b)
  const added = reviewGroups(before, design('<a href="/first">More</a>' + a + b))
  expect(added.filter((g) => g.links).map((g) => g.to)).toEqual(['/first'])
  expect(reviewGroups(before, design(b + a)).filter((g) => g.links)).toHaveLength(2)
})

it('flags all ambiguous links when a swap coincides with an insertion or deletion', () => {
  const links = (ids: string[]) => design(ids.map((id) => `<a href="/${id}">More</a>`).join(''))
  const a = links(['a', 'b'])
  const b = links(['b', 'a', 'c'])
  for (const [old, next] of [
    [a, b],
    [b, a],
  ] as const) {
    const group = reviewGroups(old, next).find((g) => g.label === 'Compare repeated links')
    expect(group?.before).toHaveLength(old === a ? 2 : 3)
    expect(group?.after).toHaveLength(next === a ? 2 : 3)
    expect(group?.detail).toContain('/b, /a, /c')
  }
})

let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.innerHTML = ''
  useFrameSaves.setState({ pending: {} })
  vi.restoreAllMocks()
})
const frame: Frame = {
  ...navigation('New'),
  id: 'f',
  canvasId: 'c',
  name: 'Parts',
  x: 0,
  y: 0,
  createdAt: 1,
  updatedAt: 10,
  updatedBy: 'Editor',
  approval: {
    status: 'needs_review',
    category: 'review',
    reopened: true,
    approvedAt: 6,
    approvedFrameUpdatedAt: 5,
    approvedBy: 'Sam',
    approvedByUserId: 's',
  },
}
async function open(readOnly = false) {
  useStore.getState().setCanvas({
    id: 'c',
    name: 'Demo',
    frames: [frame],
    createdAt: 1,
    updatedAt: 10,
    role: readOnly ? 'view' : 'edit',
  })
  const close = vi.fn()
  const save = vi.spyOn(api, 'setFrameStatus').mockResolvedValue({
    ...frame,
    updatedAt: 11,
    approval: {
      ...frame.approval!,
      status: 'ready_for_dev',
      category: 'approved',
      reopened: false,
      approvedFrameUpdatedAt: 10,
    },
  })
  vi.spyOn(api, 'approvalSnapshot').mockResolvedValue({
    updatedAt: 10,
    snapshot: { ...navigation('Old'), approvedAt: 6, approvedBy: 'Sam' },
  })
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root!.render(<FrameReview id="f" queue={['f']} readOnly={readOnly} onSelect={() => {}} onClose={close} />),
  )
  return { save, close }
}
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text)
async function click(text: string) {
  expect(button(text), text).toBeDefined()
  await act(async () => button(text)!.click())
}
async function check() {
  await click('Review changes')
  await click('Next')
  await click('Next')
  await click('All changes')
}
it('keeps navigation and wipe independent from frame approval', async () => {
  const { save, close } = await open()
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await click('Review changes')
  await click('Wipe')
  expect(document.querySelector('input[type=range]')).toBeTruthy()
  await click('Side by side')
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await click('Next')
  await click('Back')
  await click('All changes')
  await click('Continue')
  expect(document.body.textContent).toContain('Change 3 of 3')
  expect(save).not.toHaveBeenCalled()
  await click('Approve frame')
  expect(save).toHaveBeenCalledWith('f', 'approved', 10, reviewRevision(frame.html, frame.width, frame.height))
  expect(close).toHaveBeenCalledOnce()
})
it('discards progress for inherited edits even without a timestamp change, and waits for saves', async () => {
  const { save } = await open()
  await check()
  expect(button('Approve frame')).toBeDefined()
  await act(async () => useStore.getState().patchFrameLocal('f', { html: navigation('Again').html }))
  expect(document.body.textContent).toContain('0 viewed')
  expect(button('Review changes')).toBeDefined()
  act(() => useFrameSaves.setState({ pending: { f: 1 } }))
  expect(document.body.textContent).toContain('Waiting')
  expect(save).not.toHaveBeenCalled()
})
it('does not report success when the status no longer represents approval', async () => {
  const { save, close } = await open()
  save.mockResolvedValueOnce({ ...frame, approval: { ...frame.approval!, approvedFrameUpdatedAt: frame.updatedAt } })
  await check()
  await click('Approve frame')
  expect(close).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('Approval failed')
})
it('allows comparison without offering a read-only write', async () => {
  const { save } = await open(true)
  await check()
  expect(button('Approve frame')).toBeUndefined()
  expect(save).not.toHaveBeenCalled()
})

it('compares a still-approved design on demand and keeps a later review open after a delayed close', async () => {
  const signed: Frame = {
    ...frame,
    id: 'signed',
    name: 'Signed',
    approval: { ...frame.approval!, category: 'approved', status: 'ready_for_dev', reopened: false },
  }
  const manual: Frame = {
    ...frame,
    id: 'manual',
    name: 'Manual',
    approval: { ...frame.approval!, reopened: false, approvedBy: 'Lee' },
  }
  const frames = [frame, signed, manual]
  useStore.getState().setCanvas({ id: 'c', name: 'Demo', frames, createdAt: 1, updatedAt: 10 })
  const snapshot = vi
    .spyOn(api, 'approvalSnapshot')
    .mockResolvedValue({ updatedAt: 10, snapshot: { ...navigation('Old'), approvedAt: 6, approvedBy: 'Sam' } })
  let closeEarlier!: () => void
  function ReviewHost() {
    const { session, queue, openReview } = useReviewQueue('c')
    if (session?.id === 'f') closeEarlier = session.onClose
    return (
      <>
        <OpenReview.Provider value={openReview}>
          {frames.map((f) => (
            <FrameApprovalBadge key={f.id} frame={f} />
          ))}
        </OpenReview.Provider>
        <button onClick={() => openReview(queue[0]!)}>Review {queue.length}</button>
        {session && <FrameReview {...session} readOnly={false} />}
      </>
    )
  }
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => root!.render(<ReviewHost />))
  await click('Review 2')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Next frame"]')!.click())
  act(() => closeEarlier())
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Manual')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Sam')
  expect(document.querySelector('[role="dialog"] button[data-status], [role="dialog"] button [data-status]')).toBeNull()
  await act(async () => useStore.getState().removeFrame('manual'))
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Parts')
  await click('Canvas')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Review Signed"]')!.click())
  expect(snapshot).toHaveBeenLastCalledWith('signed')
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await check()
  expect(button('Approve frame')).toBeUndefined()
})

it('keeps a copy edit local to its own element without duplicating the design change', () => {
  const html = '<div><p>HD streams</p><span>Subtitles</span></div>'
  const groups = reviewGroups(design(html), design(html.replace('Subtitles', 'Subtitles available')))
  expect(groups).toHaveLength(1)
  expect(groups[0]?.values).toEqual(['Subtitles', 'Subtitles available'])
  expect(new DOMParser().parseFromString(html, 'text/html').querySelector(groups[0]!.after[0]!)?.tagName).toBe('SPAN')
})
it('reports inline spacing separately and retains an unclassified visual change', () => {
  const old = design('<section style="margin-top:16px;color:red">About</section>')
  const next = design(old.html.replace('16px', '32px'))
  expect(reviewGroups(old, next).map((g) => g.values)).toEqual([['16px', '32px']])
  expect(reviewGroups(old, design(next.html.replace('red', 'blue')))).toHaveLength(2)
})

it('shows the element thread and replies without including other frames or changing approval', async () => {
  const { save } = await open()
  const html = '<p data-doop-id="example">Subtitles</p>'
  vi.mocked(api.approvalSnapshot).mockResolvedValue({
    updatedAt: 10,
    snapshot: { ...design(html), approvedAt: 6, approvedBy: 'Sam' },
  })
  await act(async () =>
    useStore.getState().patchFrameLocal('f', { html: html.replace('Subtitles', 'Subtitles available') }),
  )
  const root = {
    id: 'thread',
    frameId: 'f',
    elementId: 'example',
    canvasId: 'c',
    text: 'Original request',
    snippet: '',
    from: 'Sam',
    at: 20,
  }
  await act(async () =>
    useStore
      .getState()
      .setComments([
        { ...root, id: 'else', frameId: 'other', text: 'Unrelated request' },
        { ...root, id: 'reply', parentId: 'thread', text: 'Updated it' },
        root,
      ]),
  )
  expect(document.body.textContent).toContain('Original request')
  expect(document.body.textContent).toContain('Updated it')
  expect(document.body.textContent).not.toContain('Unrelated request')
  expect(button('Reply')).toBeDefined()
  expect(save).not.toHaveBeenCalled()
})

it('aligns unchanged anonymous siblings and treats a renamed link as copy', () => {
  const old = design('<p>A</p><p>B</p>')
  for (const next of [
    design('<p>X</p>' + old.html),
    design(old.html + '<p>X</p>'),
    design('<p>A</p><p>X</p><p>B</p>'),
  ]) {
    for (const [a, b] of [
      [old, next],
      [next, old],
    ] as const) {
      const changes = reviewGroups(a, b)
      expect(changes).toHaveLength(1)
      expect(changes[0]?.values).toBeUndefined()
    }
  }
  expect(reviewGroups(design('<a href="/a">See</a>'), design('<a href="/a">More</a>')).map((g) => g.label)).toEqual([
    'Text changed',
  ])
  expect(reviewGroups(old, design('<p data-doop-id="ab1234">A</p><p>B</p>'))).toEqual([])
})

it('keeps the reviewed change across frame visits and annotation stamps, including a failed approval', async () => {
  const { save, close } = await open()
  const second = { ...frame, id: 'second', name: 'Another' }
  await act(async () => useStore.setState((s) => ({ canvas: { ...s.canvas!, frames: [frame, second] } })))
  const visit = async (id: string) =>
    act(async () =>
      root!.render(
        <FrameReview id={id} queue={['f', 'second']} readOnly={false} onSelect={() => {}} onClose={close} />,
      ),
    )
  await click('Review changes')
  save.mockRejectedValueOnce(new Error('offline'))
  await click('Approve frame')
  await click('Next')
  expect(document.body.textContent).toContain('Approval failed')
  await visit('second')
  expect(document.body.textContent).not.toContain('Approval failed')
  expect(document.body.textContent).toContain('0 viewed')
  await visit('f')
  expect(document.body.textContent).toContain('Change 2 of 3')
  expect(document.body.textContent).toContain('Approval failed')
  vi.mocked(api.approvalSnapshot).mockResolvedValue({
    updatedAt: 11,
    snapshot: { ...navigation('Old'), approvedBy: 'Sam', approvedAt: 6 },
  })
  await act(async () =>
    useStore
      .getState()
      .patchFrameLocal('f', { updatedAt: 11, html: frame.html.replace('<button', '<button data-doop-id="ab1234"') }),
  )
  expect(document.body.textContent).toContain('Change 2 of 3')
  await click('All changes')
  expect(document.body.textContent).toContain('2 viewed')
})

it('restores failed drafts only at the original occurrence', async () => {
  await open()
  vi.spyOn(window, 'fetch').mockImplementation(async () => Response.json([]))
  const post = vi.spyOn(api, 'addComment').mockRejectedValueOnce(new Error('offline'))
  await click('Review changes')
  await click('Comment')
  const field = document.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Unsaved note')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
  })
  expect(post).toHaveBeenCalledOnce()
  const move = async (name: string) =>
    act(async () => document.querySelector<HTMLButtonElement>('[aria-label="' + name + ' occurrence"]')!.click())
  await move('Next')
  expect(document.querySelector('textarea')).toBeNull()
  await move('Previous')
  expect(document.querySelector('textarea')?.value).toBe('Unsaved note')
  expect(document.body.textContent).toContain('Couldn’t send')
})

it('keeps approval explicit and comments available with an identical or unavailable copy', async () => {
  const { save, close } = await open()
  for (const snapshot of [null, { ...frame, approvedBy: 'Sam', approvedAt: 6 }]) {
    const updatedAt = snapshot ? 12 : 11
    vi.mocked(api.approvalSnapshot).mockResolvedValueOnce({ updatedAt, snapshot })
    await act(async () => useStore.getState().patchFrameLocal('f', { updatedAt }))
    expect(button('Comment on frame')).toBeDefined()
    expect(button('Back to canvas')).toBeDefined()
    expect(button('Approve frame')).toBeDefined()
    expect(button('Review changes')).toBeUndefined()
    expect(button('Focus')).toBeUndefined()
    expect(document.body.textContent).toContain(snapshot ? 'still awaiting review' : 'No exact approval')
    expect(document.body.textContent).not.toContain('Change 1 of 1')
  }
  expect(save).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

it('keeps style-sensitive annotations, document mode and equal-length replacements reviewable', () => {
  const base = design('<p>Play</p>')
  expect(reviewGroups(base, base)).toEqual([])
  expect(reviewGroups(base, design('<p>Stop</p>'))[0]?.values).toEqual(['Play', 'Stop'])
  expect(reviewGroups(base, design('<!doctype html>' + base.html))).toHaveLength(1)
  const css = '<style>[data-doop-id]{color:red}</style>'
  expect(reviewGroups(design(css + base.html), design(css + '<p data-doop-id="abc123">Play</p>'))).toHaveLength(1)
})

it('gates review actions across permissions and save, stream and load transitions', async () => {
  await open()
  let cases = 0
  for (const role of ['view', 'comment', 'edit'] as const)
    for (const approver of [true, false])
      for (const signed of [true, false])
        for (const pending of [true, false])
          for (const streaming of [true, false])
            for (const unloaded of [true, false]) {
              await act(async () => {
                useStore.setState({
                  canvas: {
                    ...useStore.getState().canvas!,
                    role,
                    approver,
                    frames: [{ ...frame, approval: { ...frame.approval!, category: signed ? 'approved' : 'review' } }],
                  },
                  pendingFrames: unloaded ? { f: true } : {},
                })
                useStore.getState().setStream('f', streaming ? { name: 'Agent', color: '#444' } : null)
                useFrameSaves.setState({ pending: pending ? { f: 1 } : {} })
              })
              const ready = !pending && !streaming && !unloaded
              expect(!!button('Approve frame')).toBe(ready && role === 'edit' && approver && !signed)
              const action = ['Review changes', 'Continue', 'Revisit changes'].find((name) => button(name))
              expect(!!action).toBe(ready)
              if (ready) {
                await click(action!)
                expect(!!(button('Comment') || button('Comment on frame'))).toBe(role !== 'view')
                await click('All changes')
              }
              cases++
            }
  expect(cases).toBe(96)
})
