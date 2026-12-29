// @vitest-environment happy-dom
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'
import { useFrameDrag } from '../src/components/frame/useFrameDrag'
import { useStore } from '../src/lib/store'
import * as ws from '../src/lib/ws'

const frame = {
  id: 'a',
  canvasId: 'A',
  name: 'Frame',
  x: 0,
  y: 0,
  width: 100,
  height: 80,
  html: '',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'me',
}
const canvas = { id: 'A', name: 'Canvas', frames: [frame], createdAt: 1, updatedAt: 1 }
const state = useStore.getState
const live = () => state().canvas?.frames[0]
const noop = () => {}
const pointer = (type: string, clientX: number) => new PointerEvent(type, { pointerId: 1, clientX, bubbles: true })

function Title() {
  const { beginDrag } = useFrameDrag({
    frame,
    surfaceRef: { current: null },
    clearHover: noop,
    closePopovers: noop,
    closeElementPopovers: noop,
    probeAt: noop,
  })
  return createElement('div', {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => beginDrag(event, 'title'),
  })
}

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ...frame, x: 50 })),
  )
  vi.spyOn(ws, 'sendWs').mockImplementation(noop)
  state().setCanvas({ ...canvas, role: 'edit' })
  host = document.createElement('div')
  root = createRoot(host)
  flushSync(() => root.render(createElement(Title)))
})

function startDrag() {
  host.firstElementChild!.dispatchEvent(pointer('pointerdown', 0))
  window.dispatchEvent(pointer('pointermove', 10))
  window.dispatchEvent(pointer('pointermove', 20))
  expect(live()?.x).toBe(20)
}

afterEach(() => {
  window.dispatchEvent(pointer('pointercancel', 0))
  root.unmount()
  state().setCanvas(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function drop() {
  window.dispatchEvent(pointer('pointermove', 50))
  window.dispatchEvent(pointer('pointerup', 50))
  await vi.advanceTimersByTimeAsync(100)
}

it('saves the final position once while editing', async () => {
  startDrag()
  await drop()
  expect(live()?.x).toBe(50)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledWith(
    '/api/frames/a',
    expect.objectContaining({ body: expect.stringContaining('"x":50') }),
  )
})

it('discards the preview immediately and stays cancelled if editing returns', async () => {
  startDrag()
  state().setRole('view', false)
  expect(live()?.x).toBe(0)
  state().setRole('edit', true)
  await drop()
  expect(live()?.x).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
  expect(ws.sendWs).toHaveBeenCalledTimes(1)
})

it.each([false, true])('keeps a peer move when editing ends (move again: %s)', async (again) => {
  startDrag()
  state().patchFrameLocal(frame.id, { x: 88, width: 200 })
  if (again) window.dispatchEvent(pointer('pointermove', 30))
  state().setRole('comment', false)
  await drop()
  expect(live()).toMatchObject({ x: 88, width: 200 })
  expect(fetch).not.toHaveBeenCalled()
})

it.each([20, 90])('keeps the rejoined viewer snapshot at x=%i', async (x) => {
  startDrag()
  state().setCanvas({ ...canvas, role: 'view', frames: [{ ...frame, x }] })
  await drop()
  expect(live()?.x).toBe(x)
  expect(fetch).not.toHaveBeenCalled()
  expect(ws.sendWs).toHaveBeenCalledTimes(1)
})

function dragGroup() {
  const frames: Frame[] = [
    frame,
    ...Array.from({ length: 12 }, (_, i) => ({
      ...frame,
      id: 'f' + i,
      x: (i + 1) * 200,
      locked: i === 0,
    })),
  ]
  state().setCanvas({ ...canvas, frames, role: 'edit' })
  state().selectMany(frames.map((f) => f.id).reverse())
  startDrag()
  expect(state().canvas?.frames[1]).toEqual(frames[1])
  state().removeFrame('f1')
  state().patchFrameLocal('f2', { width: 125, name: 'Renamed' })
  window.dispatchEvent(pointer('pointermove', 50))
  return frames.filter((f) => f.id !== 'f1')
}

it('drops surviving unlocked frames in canvas order with only position changes', async () => {
  const frames = dragGroup()
  state().patchFrameLocal('f3', { x: 999 })
  window.dispatchEvent(pointer('pointerup', 50))
  await vi.advanceTimersByTimeAsync(100)
  const moved = frames.filter((f) => !f.locked)
  expect(vi.mocked(fetch).mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual(
    moved.map((f) => ['/api/frames/' + f.id, { x: f.id === 'f3' ? 999 : f.x + 50, y: f.y, actor: expect.any(Object) }]),
  )
  expect(state().canvas?.frames.find((f) => f.id === 'f2')).toMatchObject({ width: 125, name: 'Renamed' })
})

it.each(['cancel', 'revoke'])('restores the group in one update and keeps peer edits on %s', async (end) => {
  const frames = dragGroup()
  state().patchFrameLocal('f4', { x: 777 })
  window.dispatchEvent(pointer('pointermove', 60))
  state().patchFrameLocal('f3', { x: 999 })
  vi.mocked(ws.sendWs).mockClear()
  const snapshots = new Set<Frame[]>()
  const stop = useStore.subscribe(({ canvas }) => {
    if (canvas) snapshots.add(canvas.frames)
  })
  if (end === 'revoke') state().setRole('view', false)
  else window.dispatchEvent(pointer('pointercancel', 0))
  stop()
  await vi.advanceTimersByTimeAsync(100)
  expect(snapshots.size).toBe(1)
  expect(state().canvas?.frames).toEqual(
    frames.map((f) => {
      if (f.id === 'f2') return { ...f, width: 125, name: 'Renamed' }
      if (f.id === 'f3') return { ...f, x: 999 }
      if (f.id === 'f4') return { ...f, x: 777 }
      return f
    }),
  )
  expect(fetch).not.toHaveBeenCalled()
  expect(state().snapGuides).toEqual([])
  if (end === 'revoke') expect(ws.sendWs).not.toHaveBeenCalled()
  else {
    expect(ws.sendWs).toHaveBeenCalledWith(expect.objectContaining({ frameId: 'f2', x: 600, width: 125 }))
    expect(ws.sendWs).not.toHaveBeenCalledWith(expect.objectContaining({ frameId: 'f1' }))
    expect(ws.sendWs).not.toHaveBeenCalledWith(expect.objectContaining({ frameId: 'f3' }))
  }
})
