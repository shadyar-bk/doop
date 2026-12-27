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
  expect(reviewGroups(null, next)[0]!.detail).toContain('No exact approval')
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
  await click('Review 3 groups')
  for (let i = 0; i < 3; i++) await click('Check & next')
}
it('checks each group before a separate approval and supports comparing and going back', async () => {
  const { save, close } = await open()
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await click('Review 3 groups')
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  await click('Compare screens')
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await click('Back')
  await check()
  expect(save).not.toHaveBeenCalled()
  await click('Approve frame')
  expect(save).toHaveBeenCalledWith('f', 'approved', 10, reviewRevision(frame.html))
  expect(close).toHaveBeenCalledOnce()
})
it('discards progress for inherited edits even without a timestamp change, and waits for saves', async () => {
  const { save } = await open()
  await check()
  expect(button('Approve frame')).toBeDefined()
  await act(async () => useStore.getState().patchFrameLocal('f', { html: navigation('Again').html }))
  expect(button('Approve frame')).toBeUndefined()
  expect(button('Review 3 groups')).toBeDefined()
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
  await click('Exit review')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Review Signed"]')!.click())
  expect(snapshot).toHaveBeenLastCalledWith('signed')
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await check()
  expect(button('Approve frame')).toBeUndefined()
})
