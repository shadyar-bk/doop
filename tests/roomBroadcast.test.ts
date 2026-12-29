import { expect, it, onTestFinished, vi } from 'vitest'
import { WebSocket } from 'ws'
import { legacyFrame } from '../server/legacyFrames.ts'
import { broadcast } from '../server/realtime/broadcast.ts'
import { discardMessages, holdMessages, release } from '../server/realtime/delivery.ts'
import { type Conn, joinConnection, leaveConnection } from '../server/realtime/rooms.ts'
import { store } from '../server/store.ts'
import type { Canvas, Frame } from '../shared/types.ts'

const actor = { kind: 'user', name: 'Ada', color: 'blue' } as const

function viewer(clientId: string, options: Partial<Conn> = {}) {
  const messages: string[] = []
  const socket = {
    readyState: Number(WebSocket.OPEN),
    send: (data: string) => messages.push(data),
    close: vi.fn(() => {
      socket.readyState = WebSocket.CLOSED
    }),
  }
  const ws = socket as unknown as WebSocket
  const conn = {
    ws,
    canvasId: 'c',
    userId: clientId,
    presence: { ...actor, clientId },
    composes: true,
    onDemand: true,
    pages: new Set(['p']),
    joinedPages: new Set(['p']),
    sent: new Map(),
    ...options,
  } as Conn
  joinConnection(conn)
  onTestFinished(() => {
    discardMessages(ws)
    leaveConnection(ws)
  })
  return { ws, socket, messages, conn }
}

it('encodes the original frame once while still choosing each viewer’s document', () => {
  const canvas: Canvas = {
    id: 'c',
    name: 'Canvas',
    frames: [],
    createdAt: 0,
    updatedAt: 0,
    tokens: [{ name: '--ink', type: 'color', value: 'blue', order: 0, updatedAt: 0, updatedBy: 'a' }],
  }
  const lookup = vi.spyOn(store, 'getCanvas').mockReturnValue(canvas)
  onTestFinished(() => lookup.mockRestore())
  const frame = { id: 'f', canvasId: 'c', pageId: 'p', html: '<p style="color:var(--ink)">Hi</p>' } as Frame
  const update = { type: 'frame:updated', frame, actor } as const
  const guest = viewer('guest', { userId: undefined, silent: true })
  const source = viewer('source', { frameViews: 'source' })
  const legacy = viewer('legacy', { composes: false })
  const member = viewer('member')
  const offPage = viewer('other', { pages: new Set() })
  const stringify = vi.spyOn(JSON, 'stringify')
  broadcast('c', update)
  const encodings = stringify.mock.calls.filter(([value]) => value === update).length
  stringify.mockRestore()
  expect(encodings).toBe(1)
  expect(guest.messages).toEqual([JSON.stringify(update)])
  expect(member.messages).toEqual(guest.messages)
  const metadata = JSON.stringify({ ...update, frame: { id: 'f', canvasId: 'c', pageId: 'p' } })
  expect(source.messages).toEqual([metadata])
  expect(offPage.messages).toEqual([metadata])
  const composed = legacyFrame(canvas, frame)
  expect(composed.frame.html).not.toBe(frame.html)
  expect(legacy.messages).toEqual([JSON.stringify({ ...update, frame: composed.frame })])
  expect(legacy.conn.sent.get('f')).toBe(composed.key)
})

it('keeps private status out of guest messages and skips excluded clients', () => {
  const member = viewer('member', { silent: true })
  const guest = viewer('guest', { userId: undefined, silent: true })
  const excluded = viewer('a')
  const presence = { ...actor, clientId: 'a' }
  const join = { type: 'presence:join', presence: { ...presence, status: 'private' } } as const
  const status = { type: 'status', clientId: 'a', status: 'private' } as const
  broadcast('c', join, 'a')
  broadcast('c', status, 'a')
  expect(member.messages).toEqual([JSON.stringify(join), JSON.stringify(status)])
  expect(guest.messages).toEqual([JSON.stringify({ ...join, presence })])
  expect(excluded.messages).toEqual([])
})

it('queues each broadcast separately for a held viewer and skips closed sockets', () => {
  const held = viewer('held')
  const live = viewer('live')
  const dropped = viewer('dropped')
  dropped.socket.readyState = WebSocket.CLOSED
  holdMessages(held.ws)
  const cursor = { type: 'cursor' as const, clientId: 'a', x: 1, y: 2 }
  const first = JSON.stringify(cursor)
  broadcast('c', cursor)
  cursor.x++
  broadcast('c', cursor)
  expect(live.messages).toEqual([first, JSON.stringify(cursor)])
  expect(held.messages).toEqual([])
  release(held.ws)
  expect(held.messages).toEqual(live.messages)
  expect(dropped.messages).toEqual([])
})

it('closes only the held viewer when its waiting messages exceed the limit', () => {
  const live = viewer('live')
  const held = viewer('held')
  holdMessages(held.ws)
  const update = { type: 'status', clientId: 'a', status: 'x'.repeat(4 * 1024 * 1024) } as const
  broadcast('c', update)
  expect(held.socket.close).not.toHaveBeenCalled()
  broadcast('c', update)
  expect(held.socket.close).toHaveBeenCalledWith(1011, 'access re-check took too long')
  release(held.ws)
  expect(held.messages).toEqual([])
  expect(live.messages).toHaveLength(2)
})
