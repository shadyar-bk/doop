// @vitest-environment happy-dom
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ...frame, x: 50 })),
  )
  vi.spyOn(ws, 'sendWs').mockImplementation(noop)
  state().setCanvas({ ...canvas, role: 'edit' })
  const host = document.createElement('div')
  root = createRoot(host)
  flushSync(() => root.render(createElement(Title)))
  host.firstElementChild!.dispatchEvent(pointer('pointerdown', 0))
  window.dispatchEvent(pointer('pointermove', 10))
  window.dispatchEvent(pointer('pointermove', 20))
  expect(live()?.x).toBe(20)
})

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
  await drop()
  expect(live()?.x).toBe(50)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledWith(
    '/api/frames/a',
    expect.objectContaining({ body: expect.stringContaining('"x":50') }),
  )
})

it('discards the preview immediately and stays cancelled if editing returns', async () => {
  state().setRole('view', false)
  expect(live()?.x).toBe(0)
  state().setRole('edit', true)
  await drop()
  expect(live()?.x).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
  expect(ws.sendWs).toHaveBeenCalledTimes(1)
})

it.each([false, true])('keeps a peer move when editing ends (move again: %s)', async (again) => {
  state().patchFrameLocal(frame.id, { x: 88, width: 200 })
  if (again) window.dispatchEvent(pointer('pointermove', 30))
  state().setRole('comment', false)
  await drop()
  expect(live()).toMatchObject({ x: 88, width: 200 })
  expect(fetch).not.toHaveBeenCalled()
})

it.each([20, 90])('keeps the rejoined viewer snapshot at x=%i', async (x) => {
  state().setCanvas({ ...canvas, role: 'view', frames: [{ ...frame, x }] })
  await drop()
  expect(live()?.x).toBe(x)
  expect(fetch).not.toHaveBeenCalled()
  expect(ws.sendWs).toHaveBeenCalledTimes(1)
})
