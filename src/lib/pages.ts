import { useMemo } from 'react'
import { useStoreWithEqualityFn } from 'zustand/traditional'
import { useStore, type State } from './store'
import { canvasPages, framePageId, pageFrames } from '../../shared/pages'
import type { ClientCanvas, Frame } from '../../shared/types'

/** The page's frames hold their current HTML here: the page is not stale (the
 *  room keeps it current), or it has no frames. A stale page is not shown, so a
 *  frame never renders from HTML this browser does not have. */
function pageReady(state: Pick<State, 'canvas' | 'stalePages'>, pageId: string): boolean {
  const { canvas } = state
  if (!canvas || !state.stalePages[pageId]) return true
  return !canvas.frames.some((frame) => framePageId(canvas, frame) === pageId)
}

/* Store frame arrays are immutable. Keep a few one-off lookups cheap, then
   share an index across page waits, shown frames and clipboard/history checks.
   A replaced array and its index can be collected together. */
const lookups = new WeakMap<readonly Frame[], { byId: Map<string, Frame | undefined>; complete: boolean }>()

export function findPageFrame(frames: readonly Frame[], id: string): Frame | undefined {
  let lookup = lookups.get(frames)
  if (!lookup) {
    lookup = { byId: new Map(), complete: false }
    lookups.set(frames, lookup)
  }
  const { byId } = lookup
  if (lookup.complete || byId.has(id)) return byId.get(id)
  if (byId.size < 8) {
    const frame = frames.find((candidate) => candidate.id === id)
    byId.set(id, frame)
    return frame
  }
  // Like find, take the first frame with a given id.
  for (const frame of frames) if (!byId.has(frame.id)) byId.set(frame.id, frame)
  lookup.complete = true
  return byId.get(id)
}

/** The frame's HTML here is current: its page is ready. A frame this canvas
 *  does not hold counts as ready, so a caller with no canvas open is not held up. */
export function frameHtmlReady(
  state: Pick<State, 'canvas' | 'stalePages'> & Partial<Pick<State, 'pendingFrames'>>,
  frameId: string,
): boolean {
  const { canvas } = state
  if (!canvas) return true
  const frame = findPageFrame(canvas.frames, frameId)
  return !frame || (!state.stalePages[framePageId(canvas, frame)] && !state.pendingFrames?.[frameId])
}

/** The page is ready and none of its frames waits for its HTML from the canvas's actor
 *  (`pendingFrames`): work on its frames' HTML (an export, an undo) can go ahead. */
export function pageHtmlReady(
  state: Pick<State, 'canvas' | 'stalePages'> & Partial<Pick<State, 'pendingFrames'>>,
  pageId: string,
): boolean {
  if (!pageReady(state, pageId)) return false
  const { canvas, pendingFrames } = state
  if (!canvas || !pendingFrames) return true
  return !canvas.frames.some((frame) => pendingFrames[frame.id] && framePageId(canvas, frame) === pageId)
}

/** A wait spanning several pages needs only one pass over the frames.
 *  Empty pages are ready even when stale. */
export function pagesHtmlReady(
  state: Pick<State, 'canvas' | 'stalePages' | 'pendingFrames'>,
  pageIds: readonly string[],
) {
  if (!state.canvas || !pageIds.length) return true
  if (pageIds.length === 1) return pageHtmlReady(state, pageIds[0]!)
  const { canvas, stalePages, pendingFrames } = state
  const wanted = new Set(pageIds)
  return !canvas.frames.some((frame) => {
    const page = framePageId(canvas, frame)
    return wanted.has(page) && (stalePages[page] || pendingFrames[frame.id])
  })
}

/** The active page's frames, once that page is ready (none while its HTML is
 *  on its way). */
function activePageFrames(state: Pick<State, 'canvas' | 'stalePages' | 'activePageId'>): Frame[] {
  const { canvas, activePageId } = state
  if (!canvas) return []
  const pageId = activePageId ?? canvasPages(canvas)[0]!.id
  return pageReady(state, pageId) ? pageFrames(canvas, pageId) : []
}

/** The open canvas with the active page's frames (`activePageFrames`). */
function pageCanvas(state: Pick<State, 'canvas' | 'stalePages' | 'activePageId'>): ClientCanvas | null {
  return state.canvas ? { ...state.canvas, frames: activePageFrames(state) } : null
}

/* what a move, a resize or a rotation changes */
const BOX_KEYS: ReadonlySet<string> = new Set(['x', 'y', 'width', 'height', 'rotation'])

/* the same frames in the same order, differing in nothing but their boxes */
function sameButBoxes(a: Frame[], b: Frame[]): boolean {
  return a === b || (a.length === b.length && a.every((frame, i) => sameButBox(frame, b[i]!)))
}

function sameButBox(a: Frame, b: Frame): boolean {
  if (a === b) return true
  const fieldsOf = (frame: Frame) => Object.keys(frame) as (keyof Frame)[]
  /* both ways round, so a field one of them lacks counts as a difference */
  return [a, b].every((frame) => fieldsOf(frame).every((key) => BOX_KEYS.has(key) || a[key] === b[key]))
}

/** The active page's frames for a view that shows no frame's box, the Layers
 *  rail: the same array until a frame comes, goes, restacks or changes in
 *  anything but its position, size or rotation, so a drag or a resize does not
 *  draw it again on every step. A frame in it can be from before a move, so
 *  what acts on a frame from there takes the store's (`deleteLayers`, the
 *  frame menus). */
export function usePageFramesIgnoringBoxes(): Frame[] {
  return useStoreWithEqualityFn(useStore, activePageFrames, sameButBoxes)
}

const NO_FRAMES: Frame[] = []

/** Every page's frames, as `usePageFramesIgnoringBoxes` gives the active one's. A page not loaded has none of its
 *  frames' HTML here. */
export function useCanvasFramesIgnoringBoxes(): Frame[] {
  return useStoreWithEqualityFn(useStore, (state) => state.canvas?.frames ?? NO_FRAMES, sameButBoxes)
}

export function usePageCanvas() {
  const canvas = useStore((s) => s.canvas)
  const activePageId = useStore((s) => s.activePageId)
  const stalePages = useStore((s) => s.stalePages)
  return useMemo(() => pageCanvas({ canvas, activePageId, stalePages }), [canvas, activePageId, stalePages])
}

export function currentPageCanvas() {
  return pageCanvas(useStore.getState())
}

/** Waiting for the room's first canvas or for the active page's frames. */
export function usePageLoading(): boolean {
  return useStore((s) => !s.canvas || (!!s.activePageId && !pageReady(s, s.activePageId)))
}

/** Visit a frame from Find or Review across pages. */
export function openFrame(frameId: string) {
  const s = useStore.getState()
  s.select(frameId)
  /* the frame alone: `select` keeps an element picked in a frame already selected */
  s.pickElement(null, true)
  s.requestFlyTo(frameId)
}
