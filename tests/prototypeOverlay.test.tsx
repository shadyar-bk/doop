// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PrototypeOverlay } from '../src/components/PrototypeOverlay'
import { registerFrameWindow, unregisterFrameWindow } from '../src/lib/frameBridge'
import { useStore } from '../src/lib/store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const host = document.createElement('div')
let root: Root
const windows = new Map<string, Window>()

function mountFrame(id: string) {
  const requests: number[] = []
  const win = {
    postMessage({ type, reqId }: { type: string; reqId: number }) {
      if (type === 'doop:proto-scan') requests.push(reqId)
    },
  } as Window
  windows.set(id, win)
  registerFrameWindow(id, win)
  function send(data: unknown) {
    window.dispatchEvent(new MessageEvent('message', { data, source: win }))
  }
  return {
    requests,
    win,
    change: () => send({ type: 'doop:frame-updated' }),
    disconnect: () => unregisterFrameWindow(id, win),
    reply: (index: number, x: number) => {
      const rect = { x, y: 0, width: 10, height: 10 }
      const interactions = [{ trigger: 'click', action: 'navigate', target: 'detail' }]
      send({ type: 'doop:proto-scan-result', reqId: requests[index], items: [{ selector: 'a', rect, interactions }] })
    },
  }
}

function show(id: string) {
  const frames = [id, 'detail'].map((name, i) => ({
    id: name,
    name,
    canvasId: 'c',
    x: i * 500,
    y: 0,
    width: 400,
    height: 300,
    html: '',
    createdAt: 0,
    updatedAt: 0,
    updatedBy: 'Test',
  }))
  useStore.setState({ canvas: { id: 'c', name: 'Test', frames, createdAt: 0, updatedAt: 0 }, prototypeMode: true })
}

function positions() {
  return [...host.querySelectorAll('[data-proto-hotspot]')].map((rect) => Number(rect.getAttribute('x')))
}

beforeEach(() => {
  vi.useFakeTimers()
  root = createRoot(host)
  show('home')
})

afterEach(() => {
  act(() => root.unmount())
  for (const [id, win] of windows) unregisterFrameWindow(id, win)
  windows.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('combines image loads within each scan and still follows later layout changes independently', async () => {
  const home = mountFrame('home')
  const detail = mountFrame('detail')
  act(() => root.render(<PrototypeOverlay />))
  for (let i = 0; i < 160; i++) home.change()
  expect(home.requests).toHaveLength(1)
  await act(async () => detail.reply(0, 20))
  expect(positions()).toEqual([520])
  await act(async () => home.reply(0, 10))
  expect(home.requests).toHaveLength(2)
  expect(positions()).toEqual([520])
  home.change()
  await act(async () => home.reply(1, 30))
  expect(home.requests).toHaveLength(3)
  await act(async () => home.reply(2, 50))
  expect(positions()).toEqual([50, 520])
  expect(detail.requests).toHaveLength(1)
})

it('drops queued work and late replies when the frame list changes or the overlay closes', async () => {
  const home = mountFrame('home')
  const next = mountFrame('next')
  act(() => root.render(<PrototypeOverlay />))
  home.change()
  await act(async () => show('next'))
  await act(async () => next.reply(0, 20))
  await act(async () => home.reply(0, 10))
  expect(home.requests).toHaveLength(1)
  expect(positions()).toEqual([20])
  next.change()
  next.change()
  act(() => root.render(null))
  await act(async () => next.reply(1, 30))
  next.change()
  expect(next.requests).toHaveLength(2)
})

it('rescans the replacement after a disconnected frame times out and ignores the late reply', async () => {
  const old = mountFrame('home')
  act(() => root.render(<PrototypeOverlay />))
  old.disconnect()
  const current = mountFrame('home')
  await act(async () => vi.advanceTimersByTimeAsync(2000))
  expect(current.requests).toHaveLength(1)
  await act(async () => current.reply(0, 40))
  await act(async () => old.reply(0, 10))
  expect(positions()).toEqual([40])
})

it('keeps a pending change when the scan fails', async () => {
  const home = mountFrame('home')
  const error = new Error('frame unavailable')
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(home.win, 'postMessage').mockImplementationOnce(() => {
    throw error
  })
  act(() => root.render(<PrototypeOverlay />))
  await act(async () => home.change())
  expect(logged).toHaveBeenCalledWith(error)
  expect(home.requests).toHaveLength(1)
  await act(async () => home.reply(0, 60))
  expect(positions()).toEqual([60])
})
