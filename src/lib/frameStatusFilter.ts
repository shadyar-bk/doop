import { readingOrder } from '../../shared/frameOrder'
import { approvalCategory, frameStatusOf, isReopened, type FrameStatus } from '../../shared/frameStatuses'
import { canvasPages, framePageId } from '../../shared/pages'
import type { Canvas, Frame } from '../../shared/types'

/** The Review shortcut needs only this total, even while the list is closed.
 *  A reopened sign-off is already in review, including on older canvases. */
export function reviewCount(frames: readonly Frame[]): number {
  return frames.reduce((count, frame) => count + Number(approvalCategory(frame.approval) === 'review'), 0)
}

/** The prefixes keep workspace ids distinct from categories (both can be "review").
 *  Count before filtering. Like Find, only read metadata, even on unloaded pages. */
export function filterFrameStatuses(
  canvas: Pick<Canvas, 'id' | 'pages' | 'frames'>,
  statuses: readonly FrameStatus[],
  filter: string,
) {
  const counts = new Map<string, number>()
  const matches = new Map<string, Frame[]>()
  function count(key: string) {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const frame of canvas.frames) {
    const status = frameStatusOf(frame.approval, statuses)
    const category = 'category:' + status.category
    const exact = 'status:' + status.id
    const changed = isReopened(frame.approval)
    count(category)
    count(exact)
    if (changed) count('changed')
    if (filter !== 'all' && filter !== category && filter !== exact && !(changed && filter === 'changed')) continue
    const pageId = framePageId(canvas, frame)
    const group = matches.get(pageId)
    if (group) group.push(frame)
    else matches.set(pageId, [frame])
  }
  counts.set('all', canvas.frames.length)
  const rows = canvasPages(canvas).flatMap((page) =>
    readingOrder(matches.get(page.id) ?? []).map((frame) => ({ page, frame })),
  )
  return { counts, rows }
}
