import { canvasPages, framePageId } from '../../shared/pages'
import { flowStartFrame } from '../../shared/prototype'
import type { ClientCanvas } from '../../shared/types'

/** The frame the prototype player opens on: the selected frame, else the
 *  page's flow start (its start frame, or its topmost visible one), else
 *  nothing to present. The Play button and ⌘⌥↩ agree through this. */
export function presentStartFrame(
  canvas: ClientCanvas | null,
  selectedId: string | null,
  activePageId: string | null,
): string | null {
  if (selectedId) return selectedId
  if (!canvas) return null
  return flowStartFrame(canvas, activePageId ?? canvasPages(canvas)[0]!.id)?.id ?? null
}

/** Availability runs on every store update. Only activation needs the flow
 *  start or the coordinates that break a tie between visible frames. */
export function canPresentFrame(
  canvas: ClientCanvas | null,
  selectedId: string | null,
  activePageId: string | null,
): boolean {
  if (selectedId) return true
  if (!canvas) return false
  const pageId = activePageId ?? canvasPages(canvas)[0]!.id
  return canvas.frames.some((frame) => !frame.hidden && framePageId(canvas, frame) === pageId)
}
