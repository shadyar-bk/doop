import { beforeEach, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'

const api = vi.hoisted(() => ({
  setPages: vi.fn(),
  setFlowStart: vi.fn(),
  updateFrame: vi.fn(),
  createFrame: vi.fn(),
  deleteFrame: vi.fn(),
  getCanvas: vi.fn(),
  duplicatePage: vi.fn(),
}))
vi.mock('../src/lib/api', () => ({
  api,
  errorMessage: (err: Error) => err.message,
  ApiError: class extends Error {
    status: number
    body: Record<string, unknown>
    constructor(status: number, text: string) {
      super(text)
      this.status = status
      this.body = JSON.parse(text)
    }
  },
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
const { ApiError } = await import('../src/lib/api')
const { useStore } = await import('../src/lib/store')
const { editorSession } = await import('../src/lib/editorSession')
const { upsertRoomFrame } = await import('../src/lib/ws')
const { savePages, moveFramesToPage, duplicatePage } = await import('../src/lib/pageEdits')
const { clearHistory, recordCreate, deleteFrameTracked, undo, redo } = await import('../src/lib/history')
const pages = [
  { id: 'first', name: 'Main' },
  { id: 'second', name: 'Exploration' },
]
const frame = {
  id: 'f',
  canvasId: 'c',
  pageId: 'second',
  name: 'Hero',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: '<h1>Hero</h1>',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'User',
} satisfies Frame
const canvas = { id: 'c', name: 'Design', pages, frames: [frame], createdAt: 0, updatedAt: 0 } satisfies Canvas
beforeEach(() => {
  vi.clearAllMocks()
  clearHistory()
  useStore.getState().setCanvas(structuredClone(canvas))
  api.setPages.mockImplementation(async (_id, next) => next)
  api.updateFrame.mockImplementation(async (id, patch) => ({ ...frame, id, ...patch }))
  api.createFrame.mockImplementation(async (canvasId, input) => ({ ...frame, ...input, canvasId, id: 'restored' }))
  api.deleteFrame.mockResolvedValue({})
})

it('ignores a page save that completes after switching canvases', async () => {
  let resolve!: (value: typeof pages) => void
  api.setPages.mockReturnValue(
    new Promise((r) => {
      resolve = r
    }),
  )
  const pending = savePages(canvas, [...pages, { id: 'third', name: 'New' }], 'third')
  const other = { ...canvas, id: 'other', frames: [], pages: [{ id: 'other-page', name: 'Other' }] }
  useStore.getState().setCanvas(other)
  resolve([...pages, { id: 'third', name: 'New' }])
  await pending
  expect(useStore.getState().canvas).toEqual(other)
  expect(useStore.getState().activePageId).toBe('other-page')
})

it('does not overwrite a newer page broadcast with an older HTTP response', async () => {
  let resolve!: (value: typeof pages) => void
  api.setPages.mockReturnValue(
    new Promise((r) => {
      resolve = r
    }),
  )
  const saved = [...pages, { id: 'third', name: 'New' }]
  const pending = savePages(canvas, saved)
  useStore.getState().setPages([...saved, { id: 'fourth', name: 'Collaborator' }])
  resolve(saved)
  await pending
  expect(useStore.getState().canvas!.pages).toHaveLength(4)
})

async function framePublications(pending: Promise<void>) {
  let count = 0
  const stop = useStore.subscribe((state, previous) => {
    if (state.canvas?.frames !== previous.canvas?.frames) count++
  })
  try {
    await pending
    return count
  } finally {
    stop()
  }
}

it.each(['edit', 'same version', 'delete', 'another move', 'no change'])(
  'keeps the room state after a move echo and %s',
  async (change) => {
    const moved = { ...frame, pageId: 'first', updatedAt: 1 }
    api.updateFrame.mockResolvedValueOnce(moved)
    const pending = moveFramesToPage(canvas, ['f'], 'first')
    upsertRoomFrame(moved)
    if (change === 'edit') upsertRoomFrame({ ...moved, updatedAt: 2, html: '<p>Agent edit</p>' })
    if (change === 'another move') upsertRoomFrame({ ...frame, updatedAt: 2 })
    if (change === 'same version') useStore.getState().patchFrameLocal('f', { name: 'New title' })
    if (change === 'delete') useStore.getState().removeFrame('f')
    const frames = useStore.getState().canvas!.frames
    const publications = await framePublications(pending)
    expect(api.updateFrame).toHaveBeenCalledTimes(1)
    expect.soft(publications).toBe(0)
    expect(useStore.getState().canvas!.frames).toEqual(frames)
    await undo()
    expect(api.updateFrame).toHaveBeenCalledTimes(change === 'delete' || change === 'another move' ? 1 : 2)
  },
)

it.each([0, 1])('applies a move at version %i without an echo while another frame changes', async (updatedAt) => {
  const other = { ...frame, id: 'other' }
  useStore.getState().setCanvas({ ...canvas, frames: [frame, other] })
  const moved = { ...frame, pageId: 'first', z: 3, updatedAt }
  api.updateFrame.mockResolvedValueOnce(moved)
  const pending = moveFramesToPage(canvas, ['f'], 'first')
  const edited = { ...other, name: 'Edited', updatedAt: 2 }
  upsertRoomFrame(edited)
  expect(await framePublications(pending)).toBe(1)
  expect(useStore.getState().canvas!.frames).toEqual([edited, moved])
})

it.each([0, 1])('keeps local edits before a move reply at version %i without an echo', async (updatedAt) => {
  const moved = { ...frame, pageId: 'first', z: 3, updatedAt }
  api.updateFrame.mockResolvedValueOnce(moved)
  const pending = moveFramesToPage(canvas, ['f'], 'first')
  useStore.getState().patchFrameLocal('f', { name: 'New title' })
  await pending
  expect(useStore.getState().canvas!.frames).toEqual([{ ...moved, name: 'New title' }])
})

it('undoes and redoes a page move as one group without deleting the created frame', async () => {
  const second = { ...frame, id: 'g' }
  useStore.getState().setCanvas({ ...canvas, frames: [frame, second] })
  recordCreate(frame)
  await moveFramesToPage(useStore.getState().canvas!, ['f', 'g'], 'first')
  await undo()
  expect(api.updateFrame.mock.calls.slice(-2)).toEqual([
    ['f', { pageId: 'second' }],
    ['g', { pageId: 'second' }],
  ])
  expect(api.deleteFrame).not.toHaveBeenCalled()
  expect(useStore.getState().activePageId).toBe('second')
  await redo()
  expect(api.updateFrame.mock.calls.slice(-2)).toEqual([
    ['f', { pageId: 'first' }],
    ['g', { pageId: 'first' }],
  ])
})

it('records successful members of a partially failed move for undo', async () => {
  useStore.getState().setCanvas({ ...canvas, frames: [frame, { ...frame, id: 'g' }] })
  // Start with one successful save, followed by a failed member.
  api.updateFrame
    .mockReset()
    .mockResolvedValueOnce({ ...frame, pageId: 'first' })
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValue({ ...frame, pageId: 'second' })
  await expect(moveFramesToPage(useStore.getState().canvas!, ['f', 'g'], 'first')).rejects.toThrow('network')
  await undo()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { pageId: 'second' })
})

it('restores a deleted frame on the first remaining page when its original page was deleted', async () => {
  deleteFrameTracked(frame)
  useStore.getState().removeFrame(frame.id)
  useStore.getState().setPages([pages[0]!])
  await undo()
  expect(api.createFrame).toHaveBeenCalledWith('c', expect.objectContaining({ pageId: 'first', html: '<h1>Hero</h1>' }))
  expect(useStore.getState().canvas!.frames[0]).toMatchObject({ id: 'restored', pageId: 'first' })
})

it('ignores frame-move replies after navigating away and stops moving the remaining frames', async () => {
  let resolve!: (value: Frame) => void
  api.updateFrame.mockReturnValue(
    new Promise((r) => {
      resolve = r
    }),
  )
  const pending = moveFramesToPage({ ...canvas, frames: [frame, { ...frame, id: 'g' }] }, ['f', 'g'], 'first')
  useStore.getState().setCanvas({ ...canvas, id: 'other', frames: [] })
  resolve({ ...frame, pageId: 'first' })
  await pending
  expect(useStore.getState().canvas!.frames).toEqual([])
  expect(api.updateFrame).toHaveBeenCalledTimes(1)
})

it('waits for an in-flight page move before choosing the undo entry', async () => {
  let resolve!: (value: Frame) => void
  api.updateFrame.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    }),
  )
  recordCreate(frame)
  const pending = moveFramesToPage(canvas, ['f'], 'first')
  const undoing = undo()
  resolve({ ...frame, pageId: 'first' })
  await pending
  await undoing
  expect(api.deleteFrame).not.toHaveBeenCalled()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { pageId: 'second' })
  await redo()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { pageId: 'first' })
  expect(useStore.getState().activePageId).toBe('first')
})

it('refreshes pages after a save conflict without replacing frame data', async () => {
  const newer = [...pages, { id: 'third', name: 'Collaborator' }]
  api.setPages.mockRejectedValue(new ApiError(409, JSON.stringify({ pages: newer })))
  api.getCanvas.mockResolvedValue({ ...canvas, pages: newer, frames: [] })
  await expect(savePages(canvas, pages)).rejects.toBeInstanceOf(ApiError)
  expect(useStore.getState().canvas!.pages).toEqual(newer)
  expect(useStore.getState().canvas!.frames).toEqual([frame])
})

it('does not overwrite a newer broadcast while refreshing after a conflict', async () => {
  let resolve!: (value: Canvas) => void
  api.setPages.mockRejectedValue(new ApiError(409, JSON.stringify({ pages })))
  api.getCanvas.mockReturnValue(
    new Promise((r) => {
      resolve = r
    }),
  )
  const pending = savePages(canvas, pages)
  await vi.waitFor(() => expect(api.getCanvas).toHaveBeenCalled())
  const newest = [...pages, { id: 'fourth', name: 'Latest' }]
  useStore.getState().setPages(newest)
  resolve({ ...canvas, pages: [...pages, { id: 'third', name: 'Older' }] })
  await expect(pending).rejects.toBeInstanceOf(ApiError)
  expect(useStore.getState().canvas!.pages).toEqual(newest)
})

it('undoes a grouped move to a remaining page when the source page was deleted, preserving redo', async () => {
  const remaining = { id: 'remaining', name: 'Archive' }
  const secondFrame = { ...frame, id: 'g' }
  useStore.getState().setCanvas({ ...canvas, pages: [remaining, ...pages], frames: [frame, secondFrame] })
  await moveFramesToPage(useStore.getState().canvas!, ['f', 'g'], 'first')
  useStore.getState().setPages([remaining, pages[0]!])
  api.updateFrame.mockImplementation(async (id, patch) => {
    if (patch.pageId === 'second') throw new Error('page not found')
    return { ...frame, id, ...patch }
  })
  await undo()
  expect(api.updateFrame.mock.calls.slice(-2)).toEqual([
    ['f', { pageId: 'remaining' }],
    ['g', { pageId: 'remaining' }],
  ])
  expect(useStore.getState().activePageId).toBe('remaining')
  await redo()
  expect(api.updateFrame.mock.calls.slice(-2)).toEqual([
    ['f', { pageId: 'first' }],
    ['g', { pageId: 'first' }],
  ])
  await undo()
  expect(api.updateFrame.mock.calls.slice(-2)).toEqual([
    ['f', { pageId: 'remaining' }],
    ['g', { pageId: 'remaining' }],
  ])
})

it('uses a remaining page when the destination is deleted before redo', async () => {
  const remaining = { id: 'remaining', name: 'Archive' }
  useStore.getState().setCanvas({ ...canvas, pages: [remaining, ...pages] })
  await moveFramesToPage(useStore.getState().canvas!, ['f'], 'first')
  await undo()
  useStore.getState().setPages([remaining, pages[1]!])
  api.updateFrame.mockImplementation(async (id, patch) => {
    if (patch.pageId === 'first') throw new Error('page not found')
    return { ...frame, id, ...patch }
  })
  await redo()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { pageId: 'remaining' })
  expect(useStore.getState().activePageId).toBe('remaining')
  await undo()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { pageId: 'second' })
})

it('restores a deleted page before restoring its deleted frame, then redoes both deletions', async () => {
  useStore.getState().setActivePage('second')
  deleteFrameTracked(frame)
  useStore.getState().removeFrame(frame.id)
  await savePages(useStore.getState().canvas!, [pages[0]!])
  expect(useStore.getState().canvas!.pages).toEqual([pages[0]])
  await undo()
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  expect(useStore.getState().activePageId).toBe('second')
  expect(api.createFrame).not.toHaveBeenCalled()
  await undo()
  expect(api.createFrame).toHaveBeenLastCalledWith('c', expect.objectContaining({ pageId: 'second' }))
  await redo()
  // Frame deletion broadcasts normally remove the recreated frame before page redo.
  useStore.getState().removeFrame('restored')
  await redo()
  expect(useStore.getState().canvas!.pages).toEqual([pages[0]])
})

it('undoes page deletion without removing a page added by a collaborator', async () => {
  useStore.getState().removeFrame(frame.id)
  await savePages(useStore.getState().canvas!, [pages[0]!])
  const collaborator = { id: 'collaborator', name: 'Shared work' }
  useStore.getState().setPages([pages[0]!, collaborator])
  await undo()
  expect(useStore.getState().canvas!.pages).toEqual([pages[0], pages[1], collaborator])
  await redo()
  expect(useStore.getState().canvas!.pages).toEqual([pages[0], collaborator])
})

it('undoes and redoes page reordering and renaming', async () => {
  await savePages(useStore.getState().canvas!, [pages[1]!, pages[0]!])
  await undo()
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  await redo()
  expect(useStore.getState().canvas!.pages).toEqual([pages[1], pages[0]])
  await savePages(useStore.getState().canvas!, [{ ...pages[1]!, name: 'Ideas' }, pages[0]!])
  await undo()
  expect(useStore.getState().canvas!.pages).toEqual([pages[1], pages[0]])
})

it('waits for page deletion to save before undoing it and preserves redo', async () => {
  useStore.getState().removeFrame(frame.id)
  let resolve!: (value: typeof pages) => void
  api.setPages.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    }),
  )
  const saving = savePages(useStore.getState().canvas!, [pages[0]!])
  const undoing = undo()
  resolve([pages[0]!])
  await saving
  await undoing
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  await redo()
  expect(useStore.getState().canvas!.pages).toEqual([pages[0]])
})

it.each(['delete', 'reconnect', 'missed creation'])(
  'keeps a copied frame gone after %s while accepting a missing echo for its sibling',
  async (change) => {
    const page = { id: 'copy', name: 'Exploration copy' }
    const copied = { ...frame, id: 'f2', pageId: page.id, updatedAt: 1 }
    const sibling = { ...copied, id: 'f3' }
    api.duplicatePage.mockResolvedValueOnce({ page, pages: [...pages, page], frames: [copied, sibling] })
    const pending = duplicatePage(canvas, 'second')
    useStore.getState().setPages([...pages, page])
    if (change !== 'missed creation') upsertRoomFrame(copied)
    if (change === 'reconnect') useStore.getState().setCanvas({ ...canvas, pages: [...pages, page] })
    else useStore.getState().removeFrame(copied.id)
    const publications = await framePublications(pending)
    expect(api.duplicatePage).toHaveBeenCalledTimes(1)
    expect(editorSession().pageCopyRemovals.size).toBe(0)
    expect.soft(publications).toBe(1)
    expect(useStore.getState().canvas!.frames).toEqual([frame, sibling])
    await undo()
    expect(api.deleteFrame.mock.calls).toEqual([[sibling.id]])
    await redo()
    expect(api.createFrame).toHaveBeenCalledTimes(1)
  },
)

it.each(['room', 'reconnect'])('leaves a copied page deleted after a %s update before the reply', async (via) => {
  const page = { id: 'copy', name: 'Copy' }
  api.duplicatePage.mockResolvedValueOnce({ page, pages: [...pages, page], frames: [] })
  const pending = duplicatePage(canvas, 'second')
  useStore.getState().setPages([...pages, page])
  if (via === 'room') useStore.getState().setPages(pages)
  else useStore.getState().setCanvas(canvas)
  await pending
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  await undo()
  expect(api.setPages).not.toHaveBeenCalled()
})

it('stops tracking removals when a page copy fails', async () => {
  api.duplicatePage.mockRejectedValueOnce(new Error('Offline'))
  await expect(duplicatePage(canvas, 'second')).rejects.toThrow('Offline')
  expect(editorSession().pageCopyRemovals.size).toBe(0)
  await undo()
  expect(api.setPages).not.toHaveBeenCalled()
})

it('shows a duplicated page and undoes it frames-first, redoing it page-first', async () => {
  const copyPage = { id: 'copy', name: 'Exploration copy' }
  const copied = { ...frame, id: 'f2', pageId: 'copy' }
  const withCopy = [pages[0]!, pages[1]!, copyPage]
  api.duplicatePage.mockResolvedValue({ page: copyPage, pages: withCopy, frames: [copied] })
  const order: string[] = []
  api.deleteFrame.mockImplementation(async (id: string) => {
    order.push(`delete ${id}`)
    return {}
  })
  api.setPages.mockImplementation(async (_id, next: typeof pages) => {
    order.push(`pages ${next.map((p) => p.id).join(',')}`)
    return next
  })
  api.createFrame.mockImplementation(async (canvasId, input) => {
    order.push(`create ${input.pageId}`)
    return { ...frame, ...input, canvasId, id: 'f3' }
  })
  useStore.getState().setActivePage('first')
  await duplicatePage(useStore.getState().canvas!, 'second')
  expect(api.duplicatePage).toHaveBeenCalledWith('c', 'second')
  expect(useStore.getState().canvas!.pages).toEqual(withCopy)
  expect(useStore.getState().canvas!.frames.map((f) => f.id)).toEqual(['f', 'f2'])
  expect(useStore.getState().activePageId).toBe('copy')

  await undo()
  expect(order).toEqual(['delete f2', 'pages first,second'])
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  expect(useStore.getState().activePageId).toBe('first')

  order.length = 0
  await redo()
  expect(order).toEqual(['pages first,second,copy', 'create copy'])
  expect(useStore.getState().canvas!.pages).toEqual(withCopy)
  expect(useStore.getState().canvas!.frames.map((f) => f.id)).toContain('f3')
  expect(useStore.getState().activePageId).toBe('copy')
})

it('undoes only the copied page, keeping a page a collaborator added meanwhile', async () => {
  const copyPage = { id: 'copy', name: 'Main copy' }
  const theirs = { id: 'theirs', name: 'Collaborator' }
  api.duplicatePage.mockResolvedValue({
    page: copyPage,
    pages: [pages[0]!, copyPage, { ...pages[1]!, name: 'Renamed' }, theirs],
    frames: [],
  })
  await duplicatePage(useStore.getState().canvas!, 'first')
  expect(useStore.getState().canvas!.pages!.map((p) => p.id)).toEqual(['first', 'copy', 'second', 'theirs'])
  await undo()
  expect(api.setPages).toHaveBeenLastCalledWith(
    'c',
    [pages[0]!, { ...pages[1]!, name: 'Renamed' }, theirs],
    [pages[0]!, copyPage, { ...pages[1]!, name: 'Renamed' }, theirs],
  )
  expect(useStore.getState().canvas!.pages!.map((p) => p.id)).toEqual(['first', 'second', 'theirs'])
})

it('keeps a duplicate retryable when its page cannot be restored on redo', async () => {
  const copyPage = { id: 'copy', name: 'Exploration copy' }
  api.duplicatePage.mockResolvedValue({
    page: copyPage,
    pages: [...pages, copyPage],
    frames: [{ ...frame, id: 'f2', pageId: 'copy' }],
  })
  await duplicatePage(useStore.getState().canvas!, 'second')
  await undo()
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  api.setPages.mockRejectedValueOnce(new Error('Too many pages'))
  await redo()
  expect(api.createFrame).not.toHaveBeenCalled()
  expect(useStore.getState().canvas!.pages).toEqual(pages)
  expect(useStore.getState().notice).toMatchObject({ text: 'Too many pages' })
  await redo()
  expect(useStore.getState().canvas!.pages).toEqual([...pages, copyPage])
  expect(api.createFrame).toHaveBeenCalledWith('c', expect.objectContaining({ pageId: 'copy' }))
})

it('keeps echoed copies and agent edits without scanning the source again for every copy', async () => {
  async function sourceReads(count: number) {
    const page = { id: 'copy', name: 'Exploration copy' }
    const source = Array.from({ length: count }, (_, i) => ({ ...frame, id: 'source' + i }))
    const frames = source.map((f, i) => ({ ...f, id: 'copy' + i, pageId: page.id }))
    const reply = { page, pages: [...pages, page], frames }
    useStore.getState().setCanvas({ ...canvas, frames: source })
    api.duplicatePage.mockResolvedValueOnce(reply)
    const copying = duplicatePage(useStore.getState().canvas!, 'second')

    const echoed = structuredClone(frames)
    Object.assign(echoed.at(-1)!, { html: '<h1>Edited</h1>', updatedAt: 1, updatedBy: 'Agent' })
    useStore.getState().setCanvas({ ...canvas, pages: reply.pages, frames: [...source, ...echoed] })
    const held = useStore.getState().canvas!.frames
    const readId = vi.fn().mockReturnValue(held[0]!.id)
    Object.defineProperty(held[0]!, 'id', { get: readId })
    await copying
    expect(useStore.getState().canvas!.frames).toBe(held)
    expect(held.slice(count)).toEqual(echoed)
    return readId.mock.calls.length
  }

  expect(await sourceReads(64)).toBe(await sourceReads(32))
})

it('does not replay the copy response over a newer broadcast of a copied frame', async () => {
  const copyPage = { id: 'copy', name: 'Exploration copy' }
  const copied = { ...frame, id: 'f2', pageId: 'copy', updatedAt: 10 }
  api.duplicatePage.mockImplementation(async () => {
    /* the creation broadcast and a collaborator's edit arrive before the response */
    useStore.getState().setPages([...pages, copyPage])
    useStore.getState().upsertFrame({ ...copied, html: '<h1>Edited</h1>', updatedAt: 20 })
    return { page: copyPage, pages: [...pages, copyPage], frames: [copied] }
  })
  await duplicatePage(useStore.getState().canvas!, 'second')
  expect(useStore.getState().canvas!.frames.find((f) => f.id === 'f2')!.html).toBe('<h1>Edited</h1>')
  expect(useStore.getState().activePageId).toBe('copy')
})

it('keeps late page results out of a fresh visit to the same canvas', async () => {
  const renamed = [{ ...pages[0]!, name: 'Old visit' }, pages[1]!]
  const copy = { id: 'third', name: 'Copy' }
  api.duplicatePage.mockResolvedValueOnce({ page: copy, pages: [...pages, copy], frames: [] })
  const pending = [
    savePages(canvas, renamed),
    duplicatePage(canvas, 'second'),
    moveFramesToPage(canvas, ['f'], 'first'),
  ]
  clearHistory()
  useStore.getState().setCanvas(structuredClone(canvas))
  await Promise.all(pending)
  await undo()
  expect(useStore.getState().canvas?.pages).toEqual(pages)
  expect(useStore.getState().canvas?.frames[0]?.pageId).toBe('second')
  expect(api.setPages).toHaveBeenCalledTimes(1)
  expect(api.updateFrame).toHaveBeenCalledTimes(1)
})

it('keeps a newer room update when a flow start fails', async () => {
  const { setFlowStart } = await import('../src/lib/prototype')
  api.setFlowStart.mockRejectedValueOnce(new Error('Offline'))
  setFlowStart('c', 'second', 'f')
  const newer = [pages[0]!, { ...pages[1]!, startFrameId: 'another' }]
  useStore.getState().setPages(newer, 'c')
  await undo()
  expect(useStore.getState().canvas?.pages).toEqual(newer)
})

it('rolls back only the rejected flow start after a background change', async () => {
  const { setFlowStart } = await import('../src/lib/prototype')
  api.setFlowStart.mockRejectedValueOnce(new Error('Offline'))
  setFlowStart('c', 'second', 'f')
  useStore.getState().setPageBackgroundLocal('second', '#123456')
  await undo()
  expect(useStore.getState().canvas?.pages).toEqual([pages[0], { ...pages[1], background: '#123456' }])
})

it('retries only the page after a partial undo and redoes the frame under its new id', async () => {
  const page = { id: 'copy', name: 'Exploration copy' }
  api.duplicatePage.mockResolvedValueOnce({
    page,
    pages: [...pages, page],
    frames: [{ ...frame, id: 'f2', pageId: page.id }],
  })
  await duplicatePage(useStore.getState().canvas!, 'second')
  api.setPages.mockRejectedValueOnce(new Error('Page busy'))
  await undo()
  expect(api.deleteFrame).toHaveBeenCalledWith('f2')
  expect(useStore.getState().canvas?.pages).toContainEqual(page)
  expect(useStore.getState().canvas?.frames.map((f) => f.id)).toEqual(['f'])

  await undo()
  expect(api.deleteFrame).toHaveBeenCalledTimes(1)
  expect(useStore.getState().canvas?.pages).toEqual(pages)

  await redo()
  expect(useStore.getState().canvas?.pages).toContainEqual(page)
  expect(api.createFrame).not.toHaveBeenCalled()
  await redo()
  expect(api.createFrame).toHaveBeenCalledWith('c', expect.objectContaining({ pageId: page.id }))
  expect(useStore.getState().selectedIds).toEqual(['restored'])
  await undo()
  expect(api.deleteFrame).toHaveBeenLastCalledWith('restored')
})

const peerSettings = { background: '#aaaaaa', startFrameId: 'f' }
const renamed = [pages[0]!, { ...pages[1]!, name: 'Revised' }]

it.each(['save', 'undo', 'redo'])('keeps a newer background and flow start after a rename (%s)', async (action) => {
  if (action !== 'save') await savePages(canvas, renamed)
  if (action === 'redo') await undo()

  const saved = action === 'undo' ? pages : renamed
  const newer = [saved[0]!, { ...saved[1]!, ...peerSettings }]
  api.setPages.mockImplementationOnce(async () => {
    useStore.getState().setPages(saved)
    useStore.getState().setPages(newer)
    return saved
  })
  if (action === 'undo') await undo()
  else if (action === 'redo') await redo()
  else await savePages(canvas, renamed)
  expect(useStore.getState().canvas!.pages).toEqual(newer)
})

it('refreshes the name after a conflict without losing a newer background or flow start', async () => {
  api.setPages.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ pages: renamed })))
  api.getCanvas.mockImplementationOnce(async () => {
    useStore.getState().setPages([pages[0]!, { ...pages[1]!, ...peerSettings }])
    return { ...canvas, pages: renamed }
  })
  await expect(savePages(canvas, renamed)).rejects.toBeInstanceOf(ApiError)
  expect(useStore.getState().canvas!.pages).toEqual([pages[0], { ...renamed[1], ...peerSettings }])
})

it('keeps a local color change made before the conflict response starts the refresh', async () => {
  api.setPages.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ pages: renamed })))
  api.getCanvas.mockResolvedValueOnce({ ...canvas, pages: renamed })
  const saving = savePages(canvas, renamed)
  useStore.getState().setPageBackgroundLocal('second', '#112233')
  await expect(saving).rejects.toBeInstanceOf(ApiError)
  expect(useStore.getState().canvas!.pages).toEqual([pages[0], { ...renamed[1], background: '#112233' }])
})

it('accepts the server’s background and flow start when neither changed during the save', async () => {
  const saved = [pages[0]!, { ...renamed[1]!, ...peerSettings }]
  api.setPages.mockResolvedValueOnce(saved)
  await savePages(canvas, renamed)
  expect(useStore.getState().canvas!.pages).toEqual(saved)
})

it('adds a copy without resetting the source page’s newer background or flow start', async () => {
  const copy = { id: 'third', name: 'Copy', background: '#abcdef' }
  const newer = [pages[0]!, { ...pages[1]!, ...peerSettings }]
  api.duplicatePage.mockImplementationOnce(async () => {
    useStore.getState().setPages(newer)
    return { page: copy, pages: [...pages, copy], frames: [] }
  })
  await duplicatePage(canvas, 'second')
  expect(useStore.getState().canvas!.pages).toEqual([...newer, copy])
  expect(useStore.getState().activePageId).toBe(copy.id)
})

it('keeps local clears when a rename reply still has the old background and flow start', async () => {
  const { setFlowStart } = await import('../src/lib/prototype')
  const painted = { ...canvas, pages: [pages[0]!, { ...pages[1]!, ...peerSettings }] }
  useStore.getState().setCanvas(painted)
  api.setPages.mockResolvedValueOnce([pages[0], { ...renamed[1], ...peerSettings }])
  api.setFlowStart.mockResolvedValueOnce(pages)
  const saving = savePages(painted, renamed)
  useStore.getState().setPageBackgroundLocal('second', null)
  setFlowStart('c', 'second', null)
  await saving
  expect(useStore.getState().canvas!.pages).toStrictEqual(renamed)
})

it('uses server values for untouched fields while reordering pages with a local color change', async () => {
  const first = { ...pages[0]!, background: '#abcdef' }
  api.setPages.mockResolvedValueOnce([{ ...pages[1], ...peerSettings }, first])
  const saving = savePages(canvas, [pages[1]!, pages[0]!])
  useStore.getState().setPageBackgroundLocal('second', '#112233')
  await saving
  expect(useStore.getState().canvas!.pages).toEqual([{ ...pages[1], startFrameId: 'f', background: '#112233' }, first])
})

it('keeps a restored page’s newer color instead of repainting it from history', async () => {
  useStore.getState().setPageBackgroundLocal('second', '#112233')
  useStore.getState().removeFrame('f')
  await savePages(useStore.getState().canvas!, [pages[0]!])
  const newer = [pages[0]!, { ...pages[1]!, background: '#aaaaaa' }]
  api.setPages.mockImplementationOnce(async () => {
    useStore.getState().setPages(newer)
    return pages
  })
  await undo()
  expect(useStore.getState().canvas!.pages).toEqual(newer)
})
