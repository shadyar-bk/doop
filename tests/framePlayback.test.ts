import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'
import { wire } from '../server/actions/effects.ts'
import {
  finishReveal,
  frameForViewers,
  isFrameStreaming,
  startFramePlayback,
  startReveal,
} from '../server/actions/playback.ts'
import { recordFrameWork } from '../server/actions/tasks.ts'
import { transaction } from '../server/journal.ts'
import { type Conn, joinConnection, leaveConnection, openRooms, room } from '../server/realtime/rooms.ts'
import { store } from '../server/store.ts'

vi.mock('../server/db/persist.ts', () => ({ saveTask: () => {} }))

const agent: Actor = { kind: 'agent', name: 'Designer', color: 'blue' }
const frame = { id: 'hero', canvasId: 'a', name: 'Hero', html: 'x'.repeat(3100) } as Frame
const viewer = { ws: {}, canvasId: 'a', silent: true } as Conn
const other = { ws: {}, canvasId: 'b' } as Conn
const sent: ServerMessage[] = []
const send = (_id: string, msg: ServerMessage) => {
  sent.push(msg)
}
const updates = () => sent.filter((msg) => msg.type === 'frame:updated').map((msg) => msg.frame.html?.length)

beforeAll(() => {
  vi.useFakeTimers()
  vi.spyOn(store, 'getFrame').mockReturnValue(frame)
  startFramePlayback()
})

afterEach(() => {
  leaveConnection(viewer.ws)
  leaveConnection(other.ws)
  finishReveal(frame.id)
  sent.length = 0
})

afterAll(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('keeps time across empty ticks, late joins and reconnects, then finishes even without viewers', () => {
  wire(
    send,
    () => {},
    openRooms,
    (id: string) => room(id).size > 0,
  )
  joinConnection(other)
  recordFrameWork(frame, agent, 'Designing')
  startReveal(frame, agent, 0)
  // 31 steps of 100 characters, followed by the final broadcast and task completion.
  vi.advanceTimersByTime(80 * 3)
  expect(updates()).toEqual([])
  expect(frameForViewers(frame).html).toBe(frame.html.slice(0, 300))
  joinConnection(viewer)
  vi.advanceTimersByTime(80)
  leaveConnection(viewer.ws)
  vi.advanceTimersByTime(80 * 2)
  joinConnection(viewer)
  vi.advanceTimersByTime(80)
  leaveConnection(viewer.ws)
  expect(updates()).toEqual([400, 700])
  vi.advanceTimersByTime(80 * 24)
  expect(isFrameStreaming(frame.id)).toBe(true)
  vi.advanceTimersByTime(80)
  expect(isFrameStreaming(frame.id)).toBe(false)
  expect(sent.slice(-3)).toMatchObject([
    { type: 'frame:updated', frame, actor: agent },
    { type: 'frame:streaming', active: false },
    { type: 'task', task: { endedAt: Date.now() } },
  ])
})

it('keeps custom subscribers informed and never publishes a rolled back reveal', () => {
  wire(send, () => {})
  expect(() =>
    transaction(() => {
      startReveal(frame, agent, 0)
      vi.advanceTimersByTime(80)
      expect(frameForViewers(frame).html).toBe('')
      throw new Error('rollback')
    }),
  ).toThrow('rollback')
  vi.advanceTimersByTime(80)
  expect(sent).toEqual([])
  expect(isFrameStreaming(frame.id)).toBe(false)
  startReveal(frame, agent, 0)
  vi.advanceTimersByTime(80 * 32)
  expect(updates()).toEqual([...Array.from({ length: 31 }, (_, i) => (i + 1) * 100), 3100])
})
