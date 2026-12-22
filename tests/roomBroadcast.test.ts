import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { store } from '../server/store.ts'
import { broadcast } from '../server/realtime/broadcast.ts'
import { discardMessages, holdMessages, release } from '../server/realtime/delivery.ts'
import { type Conn, joinConnection, leaveConnection, room } from '../server/realtime/rooms.ts'
import type { Frame, ServerMessage } from '../shared/types.ts'

const canvasId = 'broadcast'
const actor = { name: 'Ada', kind: 'user', color: '#123456' } as const
const page = 'home'
const frame: Frame = {
  id: 'card',
  canvasId,
  pageId: page,
  name: 'Card',
  x: 0,
  y: 0,
  width: 300,
  height: 200,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
  html: '<p>مرحبا</p>',
}
store.init([
  { id: canvasId, name: 'Broadcast', createdAt: 1, updatedAt: 1, pages: [{ id: page, name: 'Home' }], frames: [frame] },
])

afterEach(() => {
  vi.restoreAllMocks()
  for (const { ws } of room(canvasId)) {
    discardMessages(ws)
    leaveConnection(ws)
  }
})

function viewer(clientId: string, options: Partial<Conn> = {}, open = true) {
  const messages: string[] = []
  const close = vi.fn()
  const ws = {
    readyState: open ? WebSocket.OPEN : WebSocket.CLOSED,
    send: (data: string | Buffer, options?: { binary: boolean }) => {
      if (Buffer.isBuffer(data)) expect(options?.binary).toBe(false)
      messages.push(String(data))
    },
    close,
  } as unknown as WebSocket
  const conn: Conn = {
    canvasId,
    ws,
    userId: clientId,
    role: 'view',
    approver: false,
    presence: { clientId, ...actor },
    pages: new Set([page]),
    shown: new Set([page]),
    joinedPages: new Set([page]),
    onDemand: true,
    actorReads: false,
    composes: true,
    sent: new Map(),
    ...options,
  }
  joinConnection(conn)
  return { ws, close, sent: conn.sent, read: () => messages.map((data) => JSON.parse(data) as ServerMessage) }
}

it.each(['frame:created', 'frame:updated'] as const)(
  'encodes %s once only for viewers selected to receive the original',
  (type) => {
    const closed = viewer('closed', {}, false)
    const first = viewer('first')
    const disconnected = viewer('disconnected', {}, false)
    const held = viewer('held')
    const second = viewer('second')
    const guest = viewer('guest', { userId: undefined })
    const heldAfterReuse = viewer('held-after')
    const legacy = viewer('legacy', { composes: false })
    const source = viewer('source', { frameViews: 'source' })
    const unloaded = viewer('unloaded', { pages: new Set() })
    const excluded = viewer('author')
    holdMessages(held.ws)
    holdMessages(heldAfterReuse.ws)
    const events = [frame.html, '<p>مرحبا!</p>'].map((html) => ({ type, frame: { ...frame, html }, actor }))
    const encoded = vi.spyOn(JSON, 'stringify')
    for (const event of events) {
      broadcast(canvasId, event, 'author')
      expect(encoded.mock.calls.filter(([value]) => value === event)).toHaveLength(1)
    }
    expect(held.read()).toEqual([])
    expect(heldAfterReuse.read()).toEqual([])
    release(held.ws)
    release(heldAfterReuse.ws)
    for (const recipient of [first, second, guest, held, heldAfterReuse]) expect(recipient.read()).toEqual(events)
    for (const recipient of [source, unloaded]) {
      expect(recipient.read()).toHaveLength(2)
      for (const event of recipient.read()) expect(event).not.toHaveProperty('frame.html')
    }
    expect(legacy.sent.has(frame.id)).toBe(true)
    expect(legacy.read()).toMatchObject(events)
    for (const recipient of [closed, disconnected, excluded]) expect(recipient.read()).toEqual([])
  },
)

it('never encodes the original for metadata-only, closed or excluded recipients', () => {
  viewer('source', { frameViews: 'source' })
  viewer('closed', {}, false)
  viewer('author')
  const lazy = {
    ...frame,
    get html(): string {
      throw new Error('must not read HTML')
    },
  }
  const msg = { type: 'frame:updated', frame: lazy, actor } as const
  const encoded = vi.spyOn(JSON, 'stringify')
  broadcast(canvasId, msg, 'author')
  expect(encoded.mock.calls.some(([value]) => value === msg)).toBe(false)
})

it('counts held characters per socket and can discard one queue independently', () => {
  const large = viewer('large')
  const discarded = viewer('discarded')
  holdMessages(large.ws)
  holdMessages(discarded.ws)
  const msg = { type: 'frame:updated', frame: { ...frame, html: '界'.repeat(4 * 1024 * 1024) }, actor } as const
  broadcast(canvasId, msg)
  expect(large.close).not.toHaveBeenCalled()
  discardMessages(discarded.ws)
  release(discarded.ws)
  expect(discarded.read()).toEqual([])
  broadcast(canvasId, msg)
  expect(large.close).toHaveBeenCalledWith(1011, 'access re-check took too long')
  release(large.ws)
  expect(large.read()).toEqual([])
  expect(discarded.read()).toEqual([msg])
})
