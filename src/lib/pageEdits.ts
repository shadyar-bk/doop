import { beginMutation } from './editorMutation'
import { editorSession } from './editorSession'
import type { ClientCanvas, CanvasPageInfo, Frame } from '../../shared/types'
import { canvasPages, framePageId, mergePageReply, samePages } from '../../shared/pages'
import { stackOf } from '../../shared/frameStack'
import { api, ApiError } from './api'
import { pageBroadcastListeners, useStore } from './store'
import { upsertRoomFrame } from './ws'
import { findPageFrame } from './pages'
import { pageBackground } from '../../shared/pageBackground'
import { guidesLeaving, recordPageBackground, recordPageCopy, recordPages, recordUpdates } from './history'

export function savePages(canvas: ClientCanvas, next: CanvasPageInfo[], selectId?: string) {
  const mutation = beginMutation(canvas.id)
  return mutation.track(savePagesAndRecord())

  async function savePagesAndRecord() {
    const expected = canvasPages(canvas)
    const activeBefore = useStore.getState().activePageId
    /* the guides a deleted page takes with it, for undo to bring back */
    const leaving = guidesLeaving(canvas, next)
    try {
      const saved = await api.setPages(canvas.id, next, expected)
      const state = useStore.getState()
      if (!mutation.current() || !state.canvas) return
      const activeAfter = selectId ?? (saved.some((p) => p.id === activeBefore) ? activeBefore : saved[0]!.id)
      recordPages(canvas.id, expected, saved, activeBefore, activeAfter, leaving)
      // A newer broadcast can arrive before this HTTP response.
      const live = canvasPages(state.canvas)
      if (!samePages(live, expected) && !samePages(live, saved)) return
      state.setPages(mergePageReply(expected, live, saved), canvas.id)
      if (selectId) state.setActivePage(selectId)
    } catch (error) {
      if (!mutation.current()) return
      if (error instanceof ApiError && error.status === 409 && Array.isArray(error.body.pages)) {
        // Refresh instead of replacing a possibly newer WebSocket state with the rejected save.
        const beforeRefresh = canvasPages(useStore.getState().canvas!)
        const current = await api.getCanvas(canvas.id)
        const state = useStore.getState()
        if (mutation.current() && state.canvas) {
          const live = canvasPages(state.canvas)
          // A local color or flow edit may also predate the conflict response.
          if (samePages(live, beforeRefresh))
            state.setPages(mergePageReply(expected, live, canvasPages(current)), canvas.id)
        }
      }
      throw error
    }
  }
}

/** Copy a page and its frames in one server call, then show the copy. */
export function duplicatePage(canvas: ClientCanvas, pageId: string) {
  const mutation = beginMutation(canvas.id)
  const task = (async () => {
    const expected = canvasPages(canvas)
    const activeBefore = useStore.getState().activePageId
    /* The page can arrive before any of its frames. Only a removal seen
       during this request distinguishes a deletion from a missing echo. */
    const { pageCopyRemovals } = editorSession()
    const removed = { frames: new Set<string>(), pages: new Set<string>() }
    pageCopyRemovals.add(removed)
    let copy
    try {
      copy = await api.duplicatePage(canvas.id, pageId)
    } finally {
      pageCopyRemovals.delete(removed)
    }
    const state = useStore.getState()
    if (!mutation.current() || !state.canvas || removed.pages.has(copy.page.id)) return
    /* history holds only this action's change (the copy after its source),
       not whatever collaborators did to the list meanwhile, so undo takes
       back the copy alone */
    const after = [...expected]
    after.splice(expected.findIndex((page) => page.id === pageId) + 1, 0, copy.page)
    const frames = copy.frames.filter((f) => !removed.frames.has(f.id))
    recordPageCopy(canvas.id, expected, after, activeBefore, copy.page.id, frames)
    /* the broadcast usually lands first; a page list or frame that already
       moved on past this response is left alone */
    const live = canvasPages(state.canvas)
    if (samePages(live, expected)) state.setPages(mergePageReply(expected, live, copy.pages), canvas.id)
    for (const frame of frames) {
      const local = findPageFrame(state.canvas.frames, frame.id)
      if (local && local.updatedAt >= frame.updatedAt) continue
      if (frame.html === undefined) upsertRoomFrame(frame)
      else state.upsertFrame(frame)
    }
    useStore.getState().setActivePage(copy.page.id)
  })()
  return mutation.track(task)
}

/** An echo may already carry the move, with further edits on top. Without
 *  an echo, keep local edits made since the request alongside the move. */
function moveReply(before: Frame, local: Frame, saved: Frame): Frame | undefined {
  if (local.updatedAt > saved.updatedAt) return
  if (local === before) return saved
  if (local.updatedAt === saved.updatedAt && (local.updatedAt !== before.updatedAt || local.pageId === saved.pageId))
    return
  if (local.updatedAt !== before.updatedAt) return saved
  // A page-list broadcast can fill in a legacy frame's implicit page id.
  const edits = Object.entries(local).filter(([key, value]) => key !== 'pageId' && value !== before[key as keyof Frame])
  return { ...saved, ...Object.fromEntries(edits) }
}

export function moveFramesToPage(canvas: ClientCanvas, ids: string[], pageId: string) {
  const mutation = beginMutation(canvas.id)
  const task = (async () => {
    const moved: Parameters<typeof recordUpdates>[0] = []
    try {
      for (const id of ids) {
        if (!mutation.current()) return
        const before = useStore.getState().canvas?.frames.find((f) => f.id === id)
        if (!before || framePageId(canvas, before) === pageId) continue
        const frame = await api.updateFrame(id, { pageId })
        if (!mutation.current()) return
        const state = useStore.getState()
        const local = state.canvas?.frames.find((f) => f.id === id)
        if (!local) continue
        const reply = moveReply(before, local, frame)
        if (reply) state.upsertFrame(reply)
        else if (framePageId(canvas, local) !== pageId) continue
        /* the server puts it in front on its new page; undo puts it back
           where it was in the old page's stack, not in front there */
        moved.push({
          frameId: id,
          before: { pageId: framePageId(canvas, before), z: stackOf(before) },
          after: { pageId, z: stackOf(frame) },
        })
      }
      if (mutation.current()) useStore.getState().setActivePage(pageId)
    } finally {
      if (mutation.current()) recordUpdates(moved)
    }
  })()
  return mutation.track(task)
}

/** The color the open canvas shows for a page right now. */
function shownBackground(canvasId: string, pageId: string): string | null {
  const canvas = useStore.getState().canvas
  if (canvas?.id !== canvasId) return null
  return pageBackground(canvasPages(canvas).find((page) => page.id === pageId))
}

/* One page's color writes in flight, run one after another so they land in
   the order they were made. `saved` is what the server last accepted, which
   a failed write puts back when no newer edit of the page is queued. */
type BackgroundWrites = { tail: Promise<unknown>; latest: number; saved: string | null; shown: string | null }
/* The server must see already submitted writes in order across visits.
   Only the originating session gets the undo entry and UI updates. */
const backgroundWrites = new Map<string, BackgroundWrites>()

/** Paint a page's canvas (`#rrggbb`) or put the theme paper back (null):
 *  shown at once, saved through the API, one undo step per save that lands.
 *  A failed save puts back what the server holds, unless the page has been
 *  painted again since; a save finishing after the canvas was left (or
 *  revisited, under a fresh history) touches nothing. */
export function setPageBackground(canvas: ClientCanvas, pageId: string, color: string | null) {
  const state = useStore.getState()
  if (state.canvas?.id !== canvas.id) return Promise.resolve()
  const before = pageBackground(canvasPages(state.canvas).find((page) => page.id === pageId))
  if (before === color) return Promise.resolve()
  state.setPageBackgroundLocal(pageId, color)
  const key = `${canvas.id}:${pageId}`
  const mutation = beginMutation(canvas.id)
  const queue = backgroundWrites.get(key) ?? { tail: Promise.resolve(), latest: 0, saved: before, shown: before }
  backgroundWrites.set(key, queue)
  /* a color this queue did not paint arrived meanwhile (a teammate's): that
     is what the person saw before this edit, so it is what undo and a
     failed save go back to */
  if (before !== queue.shown) queue.saved = before
  queue.shown = color
  const seq = ++queue.latest
  /* the canvas this save was made on is still open, under the same history */
  const { current } = mutation
  /* The first room echo of this write fixes its undo color. Later room
     updates still advance the rollback color while the reply is in flight. */
  let echoedFrom: string | null | undefined
  function onPages(canvasId: string, pages: CanvasPageInfo[]) {
    if (canvasId !== canvas.id) return
    const page = pages.find((p) => p.id === pageId)
    if (!page) return
    const confirmed = pageBackground(page)
    if (confirmed === color && echoedFrom === undefined) echoedFrom = queue.saved
    queue.saved = confirmed
  }
  const task = queue.tail
    .then(() => {
      pageBroadcastListeners.add(onPages)
      return api.setPageBackground(canvas.id, pageId, color)
    })
    .then(
      () => {
        const from = echoedFrom === undefined ? queue.saved : echoedFrom
        if (echoedFrom === undefined) queue.saved = color
        if (current()) recordPageBackground(canvas.id, pageId, from, color)
      },
      (error: unknown) => {
        /* put back what the server holds, unless a newer edit of this page
           is queued or the page already shows a color from elsewhere */
        if (current() && queue.latest === seq && shownBackground(canvas.id, pageId) === queue.shown) {
          useStore.getState().setPageBackgroundLocal(pageId, queue.saved)
          queue.shown = queue.saved
        }
        throw error
      },
    )
    .finally(() => {
      pageBroadcastListeners.delete(onPages)
      if (queue.latest === seq) backgroundWrites.delete(key)
    })
  void mutation.track(task)
  /* the queue carries on past a failed write; the caller still hears of it */
  queue.tail = task.catch(() => undefined)
  return task
}
