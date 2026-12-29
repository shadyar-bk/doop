// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import {
  onFrameChange,
  onFrameMessage,
  onTextSelection,
  registerFrameWindow,
  unregisterFrameWindow,
} from '../src/lib/frameBridge'

/* onFrameMessage: a message from a frame's window reaches the subscriptions
   of that window, and only those, without asking every other frame's which
   window it is */

/* a frame's window, as far as the editor's listener sees it: the source of a message */
const frameWindow = () => ({}) as Window

function post(from: Window, type = 'doop:frame-ready') {
  window.dispatchEvent(new MessageEvent('message', { data: { type }, source: from }))
}

const unsubscribes: (() => void)[] = []
function subscribe(from: () => Window | null | undefined) {
  const heard = vi.fn()
  unsubscribes.push(onFrameMessage(from, heard))
  return heard
}

afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe()
})

it('routes panel updates and text selections only from the current window, even after replacement', () => {
  const old = frameWindow()
  const current = frameWindow()
  const changed = vi.fn()
  const selected = vi.fn()
  const heard = subscribe(() => current)
  unsubscribes.push(onFrameChange('a', changed), onTextSelection('a', selected))
  registerFrameWindow('a', old)
  registerFrameWindow('a', current)
  unregisterFrameWindow('a', old)
  expect(changed).toHaveBeenCalledTimes(2)
  changed.mockClear()
  post(old, 'doop:frame-updated')
  post(old, 'doop:text-selection')
  post(current, 'doop:text-selection')
  expect(changed).not.toHaveBeenCalled()
  expect(selected).toHaveBeenCalledOnce()
  post(current, 'doop:frame-updated')
  unregisterFrameWindow('a', current)
  post(current, 'doop:frame-updated')
  post(current, 'doop:text-selection')
  expect(changed).toHaveBeenCalledOnce()
  expect(selected).toHaveBeenCalledOnce()
  expect(heard).toHaveBeenCalledTimes(4)
})

it('notifies panels in frame registration order, then still delivers messages when no panel is open', () => {
  const win = frameWindow()
  registerFrameWindow('a', win)
  registerFrameWindow('b', win)
  unsubscribes.push(
    () => unregisterFrameWindow('a', win),
    () => unregisterFrameWindow('b', win),
  )
  const order: string[] = []
  const offB = onFrameChange('b', () => order.push('b'))
  const offA = onFrameChange('a', () => order.push('a'))
  unsubscribes.push(
    onFrameMessage(
      () => win,
      () => order.push('message'),
    ),
  )
  post(win, 'doop:frame-updated')
  offB()
  offA()
  post(win, 'doop:frame-updated')
  expect(order).toEqual(['a', 'b', 'message', 'message'])
})

it("reaches the sender's subscriptions only", () => {
  const a = frameWindow()
  const b = frameWindow()
  const heardA = subscribe(() => a)
  const alsoA = subscribe(() => a)
  const heardB = subscribe(() => b)
  post(a)
  expect(heardA).toHaveBeenCalledOnce()
  expect(alsoA).toHaveBeenCalledOnce()
  expect(heardB).not.toHaveBeenCalled()
})

it('ignores what is not a runtime message', () => {
  const a = frameWindow()
  const heard = subscribe(() => a)
  post(a, 'something-else')
  window.dispatchEvent(new MessageEvent('message', { data: 'doop:frame-ready', source: a }))
  expect(heard).not.toHaveBeenCalled()
})

it('hears an iframe that had no window yet when it subscribed', () => {
  let win: Window | null = null
  const heard = subscribe(() => win)
  const other = frameWindow()
  subscribe(() => other)
  post(other)
  win = frameWindow()
  post(win)
  expect(heard).toHaveBeenCalledOnce()
})

it('follows an iframe to its new window, and leaves the old one', () => {
  const old = frameWindow()
  let win = old
  const heard = subscribe(() => win)
  post(old)
  win = frameWindow()
  post(old)
  post(win)
  expect(heard).toHaveBeenCalledTimes(2)
})

it('stops at once for a subscription dropped by an earlier handler', () => {
  const a = frameWindow()
  let dropLater = () => {}
  unsubscribes.push(
    onFrameMessage(
      () => a,
      () => dropLater(),
    ),
  )
  const later = vi.fn()
  dropLater = onFrameMessage(() => a, later)
  post(a)
  expect(later).not.toHaveBeenCalled()
  post(a)
  expect(later).not.toHaveBeenCalled()
})

it("reads only the sender's subscriptions once it knows the windows", () => {
  const windows = Array.from({ length: 100 }, frameWindow)
  let reads = 0
  for (const win of windows)
    subscribe(() => {
      reads++
      return win
    })
  post(windows[0]!)
  reads = 0
  for (let i = 0; i < 50; i++) post(windows[i % windows.length]!)
  /* one read per message: the sender's own subscription, checked before it hears */
  expect(reads).toBe(50)
})
