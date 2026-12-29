import { afterEach, describe, expect, it } from 'vitest'
import { useCamera } from '../src/lib/camera'
import { usePeerCursors, useStore } from '../src/lib/store'
import type { Canvas, Presence } from '../shared/types'

/* The camera lives in its own store (src/lib/camera.ts): a pan or zoom step must not wake the thousands of
   useStore selectors a large canvas mounts, and the canvas store's rules for it (a move of our own ends a follow, a
   page switch starts the new page at the origin) still hold. */

const peer: Presence = { clientId: 'p1', name: 'Ada', color: '#123', kind: 'user' }

function wakes(store: { subscribe: (listener: () => void) => () => void }, act: () => void): number {
  let woken = 0
  const unsubscribe = store.subscribe(() => woken++)
  act()
  unsubscribe()
  return woken
}

afterEach(() => useStore.getState().setFollowing(null))

describe('the camera store', () => {
  it('takes a camera step without waking the canvas store', () => {
    const s = useStore.getState()
    expect(wakes(useStore, () => s.setViewport({ x: 10, y: 20, zoom: 2 }))).toBe(0)
    expect(wakes(useStore, () => s.setViewportFollowing({ x: 11, y: 21, zoom: 2 }))).toBe(0)
    expect(useCamera.getState().viewport).toEqual({ x: 11, y: 21, zoom: 2 })
  })

  it('ends a follow on a move of our own, and keeps it for the follow loop', () => {
    const s = useStore.getState()
    s.setPresences([peer])
    s.setFollowing('p1')
    s.setViewportFollowing({ x: 1, y: 2, zoom: 1 })
    expect(useStore.getState().following).toBe('p1')
    expect(wakes(useCamera, () => s.setViewport({ x: 3, y: 4, zoom: 1 }))).toBe(1)
    expect(useStore.getState().following).toBeNull()
  })

  it('resets on a page switch, after the page has changed', () => {
    const s = useStore.getState()
    s.setCanvas({
      id: 'camera',
      name: 'c',
      frames: [],
      pages: [
        { id: 'p1', name: 'One' },
        { id: 'p2', name: 'Two' },
      ],
    } as unknown as Canvas)
    s.setActivePage('p1')
    s.setViewport({ x: 50, y: 60, zoom: 3 })
    /* what a subscriber sees as the page changes: the outgoing page's camera, which the Stage keeps */
    let seen: unknown = null
    const unsubscribe = useStore.subscribe((now, prev) => {
      if (now.activePageId !== prev.activePageId) seen = useCamera.getState().viewport
    })
    s.setActivePage('p2')
    unsubscribe()
    expect(seen).toEqual({ x: 50, y: 60, zoom: 3 })
    expect(useCamera.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 })
  })
})

describe('peer cursors', () => {
  it('moves without waking the canvas and drops late moves after a departure', () => {
    const s = useStore.getState()
    s.setPresences([peer, { ...peer, clientId: 'other', cursor: { x: 8, y: 9 } }])
    expect(wakes(useStore, () => s.setCursor('p1', 3, 4))).toBe(0)
    expect(usePeerCursors.getState().p1).toEqual({ x: 3, y: 4 })
    s.removePresence('p1')
    s.setCursor('p1', 5, 6)
    expect(usePeerCursors.getState()).toEqual({ other: { x: 8, y: 9 } })
    s.upsertPresence(peer)
    expect(usePeerCursors.getState().p1).toBeUndefined()
  })

  it('replaces positions on reconnect and when the same client joins again', () => {
    const s = useStore.getState()
    s.setPresences([peer])
    s.setFollowing('p1')
    s.setCursor('p1', 3, 4)
    s.setConnected(false)
    expect(usePeerCursors.getState()).toEqual({})
    s.setConnected(true)
    s.setPresences([{ ...peer, cursor: { x: 7, y: 8 } }])
    expect(useStore.getState().following).toBe('p1')
    expect(usePeerCursors.getState().p1).toEqual({ x: 7, y: 8 })
    s.setPeerViewport('p1', { x: 1, y: 2, zoom: 1, width: 800, height: 600 })
    s.upsertPresence(peer)
    expect(usePeerCursors.getState()).toEqual({})
    expect(useStore.getState().peerViewports).toEqual({})
    s.setCursor('p1', 5, 6)
    s.setPresences([peer])
    expect(usePeerCursors.getState()).toEqual({})
  })

  it('keeps positions on a canvas refresh and forgets them when switching tabs', () => {
    const s = useStore.getState()
    const canvas = { id: 'a', name: 'A', frames: [], createdAt: 0, updatedAt: 0 }
    s.setCanvas(canvas)
    s.setPresences([peer])
    s.setCursor('p1', 3, 4)
    s.setCanvas({ ...canvas, name: 'Renamed' })
    expect(usePeerCursors.getState().p1).toEqual({ x: 3, y: 4 })
    s.setCanvas({ ...canvas, id: 'b' })
    s.setCursor('p1', 5, 6)
    expect(usePeerCursors.getState()).toEqual({})
    s.upsertPresence(peer)
    s.setCursor('p1', 7, 8)
    s.setCanvas(null)
    expect(usePeerCursors.getState()).toEqual({})
  })
})
