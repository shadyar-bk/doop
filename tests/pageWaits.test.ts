// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ClientMessage, Frame, ServerMessage, WireCanvas } from '../shared/types'

/* What the editor asks the room for, and what it waits on, as pages come and
   go: a waiter follows a frame to the page it moves to, the pages shown
   outside the editor's page stay wanted (and in the room's memory) while they
   are up, and a server from before page loading sends every page whole. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

/** the room's socket, played by the test */
const room = vi.hoisted(() => ({
  sent: [] as unknown[],
  socket: null as null | { onmessage?: (e: { data: string }) => void; onclose?: (e: { code: number }) => void },
}))
vi.stubGlobal(
  'WebSocket',
  class {
    static OPEN = 1
    readyState = 0
    onopen?: () => void
    constructor() {
      room.socket = this as never
      queueMicrotask(() => {
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(data: string) {
      room.sent.push(JSON.parse(data))
    }
    close() {
      this.readyState = 3
    }
  },
)

const { usePeerCursors, useStore } = await import('../src/lib/store')
const { openEditorSession } = await import('../src/lib/editorSession')
const { frameHtmlReady } = await import('../src/lib/pages')
const { connect, disconnect, loadFramePages, loadPages, showFrames } = await import('../src/lib/ws')

const frame = (id: string, pageId: string, html = `<p>${id}</p>`): Frame => ({
  id,
  canvasId: 'c',
  pageId,
  name: id,
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
})
const pages = ['first', 'second', 'third'].map((id) => ({ id, name: id }))
const home = frame('home', 'first')
const card = frame('card', 'second')

function wire(frames: Frame[], loaded: readonly string[]): WireCanvas {
  return {
    id: 'c',
    name: 'Canvas',
    pages,
    frames: frames.map(({ html, ...meta }) => (loaded.includes(meta.pageId!) ? { ...meta, html } : meta)),
    createdAt: 1,
    updatedAt: 1,
  }
}

function deliver(message: ServerMessage) {
  room.socket?.onmessage?.({ data: JSON.stringify(message) })
}

function init(canvas: WireCanvas, loadedPageIds?: string[]) {
  deliver({
    type: 'init',
    canvas,
    ...(loadedPageIds ? { loadedPageIds } : {}),
    presences: [],
    activity: [],
    tasks: [],
    feedback: [],
    comments: [],
    decisions: [],
    proposals: [],
    selfColor: '#000',
    serverBuild: 'dev',
  } as ServerMessage)
}

const sent = <T extends ClientMessage['type']>(type: T) =>
  (room.sent as ClientMessage[]).filter(
    (message): message is Extract<ClientMessage, { type: T }> => message.type === type,
  )

async function join(frames: Frame[], loaded: string[]) {
  connect('c')
  await vi.waitFor(() => expect(sent('join').length).toBeGreaterThan(0))
  init(wire(frames, loaded), loaded)
}

beforeEach(() => {
  room.sent.length = 0
  useStore.getState().setCanvas(null)
})
afterEach(() => {
  disconnect()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function retry(after: number) {
  const before = room.socket
  before!.onclose!({ code: 1006 })
  await vi.advanceTimersByTimeAsync(after - 1)
  expect(room.socket).toBe(before)
  await vi.advanceTimersByTimeAsync(1)
  expect(room.socket).not.toBe(before)
}

it('ignores an old socket’s cursor when the same peer is on the next tab', async () => {
  await join([home], ['first'])
  const presence = { clientId: 'peer', name: 'Ada', color: '#123', kind: 'user' } as const
  const move = { type: 'cursor', clientId: 'peer', x: 10, y: 20 } as const
  deliver({ type: 'presence:join', presence })
  deliver(move)
  expect(usePeerCursors.getState().peer).toEqual({ x: 10, y: 20 })
  const previous = room.socket
  disconnect()
  expect(usePeerCursors.getState()).toEqual({})

  await join([home], ['first'])
  deliver({ type: 'presence:join', presence })
  previous!.onmessage!({ data: JSON.stringify(move) })
  expect(usePeerCursors.getState()).toEqual({})
  deliver({ ...move, x: 30 })
  expect(usePeerCursors.getState().peer).toEqual({ x: 30, y: 20 })
})

it('keeps a pending page read when a previous connection retries', async () => {
  await join([home, card], ['first'])
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const hide = showFrames(['card'])
  try {
    expect(sent('page:load').map((m) => m.pageId)).toEqual(['second'])
    deliver({ type: 'page:failed', pageId: 'second' })
    await retry(900)
    init(wire([home, card], ['first']), ['first'])
    expect(sent('page:load').map((m) => m.pageId)).toEqual(['second', 'second'])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(sent('page:load')).toHaveLength(2)
  } finally {
    hide()
  }
})

it('spreads room retries, backs off through failed joins and resets after init', async () => {
  await join([home], ['first'])
  vi.useFakeTimers()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
  for (const ms of [900, 1800, 3600, 7200, 14_400, 15_000, 15_000]) await retry(ms)
  init(wire([home], ['first']), ['first'])
  random.mockReturnValue(0)
  await retry(600)
  const last = room.socket
  last!.onclose!({ code: 1006 })
  disconnect()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(room.socket).toBe(last)
})

it('requests the remembered page on join and opens it without a second load', async () => {
  const visit = openEditorSession('c', 'alice')
  visit.views.save('second', { x: -40, y: 12, zoom: 2 }, { width: 900, height: 600 })
  visit.dispose()
  const reopened = openEditorSession('c', 'alice')
  try {
    await join([home, card], ['second'])
    expect(sent('join')[0]?.pageId).toBe('second')
    expect(useStore.getState().activePageId).toBe('second')
    expect(sent('page:load')).toEqual([])
  } finally {
    reopened.dispose()
  }
})

it('takes a full init from a server from before page loading as every page loaded', async () => {
  /* this tab had the second page stale when the room went away */
  useStore.getState().setCanvas(wire([home, card], ['first']), ['first'])
  expect(useStore.getState().stalePages).toEqual({ second: true, third: true })
  connect('c')
  await vi.waitFor(() => expect(sent('join').length).toBe(1))
  /* the older server sends every frame whole and no loadedPageIds */
  init(wire([home, card], ['first', 'second', 'third']))
  expect(useStore.getState().stalePages).toEqual({})
  expect(useStore.getState().canvas!.frames.find((f) => f.id === 'card')!.html).toBe('<p>card</p>')
})

it('waits for the page a frame moves to while it is waited on, and gives up when it is deleted', async () => {
  await join([home, card], ['first'])
  let done = false
  const waiting = loadFramePages(['card']).then(() => (done = true))
  expect(sent('page:load').map((m) => m.pageId)).toEqual(['second'])

  /* another editor moves the frame to the third page, which this browser has not read either */
  const { html: _html, ...moved } = { ...card, pageId: 'third', updatedAt: 2 }
  deliver({ type: 'frame:updated', frame: moved, actor: { name: 'Bob', kind: 'user', color: '#00f' } })
  await vi.waitFor(() => expect(sent('page:load').map((m) => m.pageId)).toContain('third'))
  await Promise.resolve()
  expect(done).toBe(false)

  deliver({ type: 'page:frames', pageId: 'third', frames: [{ ...card, pageId: 'third', updatedAt: 2 }] })
  await waiting
  expect(useStore.getState().canvas!.frames.find((f) => f.id === 'card')!.html).toBe('<p>card</p>')

  /* a frame deleted while waited on ends the wait */
  useStore.getState().setPageStale('third')
  const gone = loadFramePages(['card'])
  deliver({
    type: 'frame:deleted',
    frameId: 'card',
    actor: { name: 'Bob', kind: 'user', color: '#00f' },
  } as ServerMessage)
  await expect(gone).rejects.toThrow(/deleted/)
})

it('keeps a page shown outside the editor wanted and in the room while it is up, through failed reads', async () => {
  vi.useFakeTimers()
  await join([home, card], ['first'])
  const hide = showFrames(['card'])
  expect(sent('pages:shown').at(-1)?.pageIds).toEqual(['first', 'second'])
  expect(sent('page:load').map((m) => m.pageId)).toEqual(['second'])

  /* the page's storage is away for longer than a one-off wait would last */
  await vi.advanceTimersByTimeAsync(60_000)
  deliver({ type: 'page:failed', pageId: 'second' })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(sent('page:load').map((m) => m.pageId)).toEqual(['second', 'second'])

  hide()
  expect(sent('pages:shown').at(-1)?.pageIds).toEqual(['first'])
})

it('pins every shown page and never reads back a page dropped while nothing shows it', async () => {
  await join([home, card], ['first'])
  /* a prototype moves from the editor's page to a screen on the second page */
  const hide = showFrames(['card'])
  deliver({ type: 'page:frames', pageId: 'second', frames: [card] })
  expect(sent('pages:shown').at(-1)?.pageIds).toEqual(['first', 'second'])
  const loads = sent('page:load').length
  const announcements = sent('pages:shown').length

  /* the screen leaves; the room lets the second page go: it stays unread here */
  hide()
  expect(sent('pages:shown').at(-1)?.pageIds).toEqual(['first'])
  deliver({ type: 'page:dropped', pageId: 'second' })
  await Promise.resolve()
  expect(useStore.getState().stalePages.second).toBeTruthy()
  expect(sent('page:load')).toHaveLength(loads)
  expect(sent('pages:shown')).toHaveLength(announcements + 1)
})

it('shares frame lookups across a batch, and skips unrelated updates while waiting', async () => {
  await join([home], ['first'])
  const ids = Array.from({ length: 200 }, (_, i) => String(i))
  let reads = 0
  const frames = ids.map((id) => ({
    ...frame(id, 'second'),
    get id() {
      reads++
      return id
    },
    get pageId() {
      reads++
      return 'second'
    },
  }))
  useStore.setState({ canvas: { ...useStore.getState().canvas!, frames } })
  const hide = showFrames(ids)
  try {
    expect(sent('pages:shown').at(-1)?.pageIds).toEqual(['first', 'second'])
    const waiting = loadFramePages([...ids, 'missing'])
    for (const id of ids) expect(frameHtmlReady(useStore.getState(), id)).toBe(false)
    expect(reads).toBeLessThan(20 * ids.length)
    reads = 0
    useStore.getState().setConnected(false)
    expect(reads).toBe(0)
    useStore.getState().upsertFrame(frame('199', 'third'))
    expect(sent('pages:shown').at(-1)?.pageIds).toEqual(['first', 'second', 'third'])
    useStore.getState().removeFrame('199')
    await expect(waiting).rejects.toThrow(/deleted/)
  } finally {
    hide()
  }
})

it('keeps the first match and uses current pages and pending reads with the same frame list', async () => {
  const frames = [home, { ...card, id: home.id }, frame('sibling', 'first')]
  await join(frames, ['first'])
  const ids = [...Array.from({ length: 20 }, (_, i) => String(i)), home.id, home.id]
  await loadFramePages(ids)
  expect(frameHtmlReady(useStore.getState(), home.id)).toBe(true)
  useStore.setState({ pendingFrames: { sibling: true } })
  const waiting = loadFramePages(ids)
  useStore.setState({ pendingFrames: { home: true } })
  expect(frameHtmlReady(useStore.getState(), home.id)).toBe(false)
  useStore.setState({ canvas: { ...useStore.getState().canvas!, id: 'different' } })
  await expect(waiting).rejects.toThrow(/canvas changed/)
})

it('waits for siblings on requested pages, but ignores empty stale pages and other pending frames', async () => {
  await join([home, card], ['first', 'second'])
  useStore.setState({ pendingFrames: { home: true, card: true } })
  let done = false
  const waiting = loadPages(['first', 'third']).then(() => (done = true))
  await Promise.resolve()
  expect(done).toBe(false)
  useStore.setState({ pendingFrames: { card: true } })
  await waiting
})

it('retries a batch on reconnect and stops asking after its deadline', async () => {
  await join([home, card], ['first'])
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const waiting = loadFramePages(['home', 'card'])
  await retry(900)
  init(wire([home, card], ['first']), ['first'])
  expect(sent('page:load').map((m) => m.pageId)).toEqual(['second', 'second'])
  const expired = expect(waiting).rejects.toThrow(/did not load/)
  await vi.advanceTimersByTimeAsync(30_000)
  await expired
  deliver({ type: 'page:failed', pageId: 'second' })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(sent('page:load')).toHaveLength(2)
})
