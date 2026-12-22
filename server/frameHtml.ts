import { syncMarkerIn } from './syncMarker.ts'
import type { ComponentDef } from '../shared/components.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { RenderCache } from '../shared/renderCache.ts'
import type { Frame, WireFrame } from '../shared/types.ts'

/**
 * A frame's `html` is the one field the server does not keep for every
 * canvas: boot reads frames without it, and `store.loadPages` fills it in per
 * page when something needs the page (see store.ts). Until then the
 * property is an accessor that throws on read, so a code path that forgot to
 * load fails loudly instead of seeing an empty design and saving it back.
 * Assigning `html` always works: a write replaces the whole document, so it
 * needs nothing loaded first.
 */

export class FrameHtmlNotLoadedError extends Error {
  readonly frameId: string
  readonly canvasId: string

  constructor(frameId: string, canvasId: string) {
    super(
      `frame ${frameId}'s HTML was read before its page of canvas ${canvasId} was loaded — await store.loadPages (or store.load) at the entry point`,
    )
    this.frameId = frameId
    this.canvasId = canvasId

    this.name = 'FrameHtmlNotLoadedError'
  }
}

/** Called on every read of an unloaded frame's html, so the store can start
 *  loading that frame's page and a retry succeeds. */
let onMiss: (canvasId: string, frameId: string) => void = () => {}

export function setHtmlMissHandler(handler: (canvasId: string, frameId: string) => void) {
  onMiss = handler
}

// The descriptor is the version. Journal rollback can reinstate it
// without rendering, and a plain assignment always retires the source.
const views = new RenderCache(16 * 1024 * 1024, 256)
interface Resident {
  source: SourceHtml
  key: symbol
  // A deferred component refresh only has a sizing estimate until its first verified render.
  size: number | ReturnType<typeof htmlOverview>
  digest?: string
  defs?: readonly ComponentDef[]
}
const readers = new WeakMap<() => string, Resident>()

export function resident(frame: Pick<WireFrame, 'html'>) {
  const get = Object.getOwnPropertyDescriptor(frame, 'html')?.get
  return get && readers.get(get)
}

// SHA-256 of the verified expansion (UTF-16LE), available without invoking the getter.
export function residentDigest(frame: WireFrame) {
  return resident(frame)?.digest
}

export function residentSource(frame: WireFrame) {
  return resident(frame)?.source
}

/** Capture these from the expanded view while it is available. The compact source
 * may have a different length or hide a marker inside a component. */
function htmlOverview(html: string) {
  return { length: html.length, empty: html.trim().length === 0, syncMarker: syncMarkerIn(html) }
}

export function residentOverview(frame: Pick<WireFrame, 'html'>) {
  const size = resident(frame)?.size
  return typeof size === 'number' ? undefined : size
}

/** For accounting and worker sizing only. A pending refresh can give an
 * estimate here. Agent summaries always report the exact rendered length. */
export function loadedHtmlLength(frame: Frame) {
  const size = resident(frame)?.size
  return typeof size === 'number' ? size : (size?.length ?? frame.html.length)
}

// A plain frame has no resident descriptor. Issue an opaque key lazily so
// derived indexes need not retain the frame, its document or its components.
const versions = new WeakMap<Frame, { html: string; key: symbol }>()

export function htmlKey(frame: Frame): symbol {
  const compact = resident(frame)
  if (compact) return compact.key
  const html = frame.html
  const version = versions.get(frame)
  if (version?.html === html) return version.key
  const key = Symbol()
  versions.set(frame, { html, key })
  return key
}

export function forgetView(frame: Frame) {
  versions.delete(frame)
  const current = resident(frame)
  if (current) views.delete(current.key)
}

export function setResidentSource(
  frame: Frame,
  source: SourceHtml,
  render: (entry: Resident) => string,
  initial: string | number,
  digest?: string,
  defs?: readonly ComponentDef[],
) {
  forgetView(frame)
  const key = Symbol()
  // A verified cold read already paid for the first expansion. Reuse it for
  // the join that caused the load, within the usual bounded cache.
  if (typeof initial === 'string') views.read(key, () => initial)
  const size = typeof initial === 'string' ? htmlOverview(initial) : initial
  const entry: Resident = { source, key, size, digest, defs }
  const get = () =>
    views.read(key, () => {
      const html = render(entry)
      if (typeof entry.size === 'number') entry.size = entry.digest ? htmlOverview(html) : html.length
      return html
    })
  readers.set(get, entry)
  Object.defineProperty(frame, 'html', {
    enumerable: true,
    configurable: true,
    get,
    set(this: Frame, html: string) {
      setHtml(this, html)
    },
  })
}

export function setHtml(frame: Frame, html: string) {
  forgetView(frame)
  Object.defineProperty(frame, 'html', { value: html, writable: true, enumerable: true, configurable: true })
}

export function unloadHtml(frame: Frame) {
  forgetView(frame)
  Object.defineProperty(frame, 'html', {
    enumerable: true,
    configurable: true,
    get() {
      onMiss(frame.canvasId, frame.id)
      throw new FrameHtmlNotLoadedError(frame.id, frame.canvasId)
    },
    set(html: string) {
      setHtml(frame, html)
    },
  })
}

export function htmlLoaded(frame: Frame): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(frame, 'html')
  return descriptor !== undefined && ('value' in descriptor || residentSource(frame) !== undefined)
}

/** A standalone copy of a frame carrying `html`, for a render of one frame
 *  whose canvas is not loaded. Spreading the frame would read its html. */
export function withHtml(frame: Frame, html: string): Frame {
  const copy = {} as Frame
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(frame))) {
    if (key !== 'html') Object.defineProperty(copy, key, descriptor)
  }
  setHtml(copy, html)
  return copy
}

/** A frame's fields without `html`, for a room message to a browser that has
 *  not loaded the frame's page. Never reads the html, loaded or not. */
export function frameMeta(frame: WireFrame): WireFrame {
  const meta: Record<string, unknown> = {}
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(frame))) {
    if (key !== 'html' && 'value' in descriptor) meta[key] = descriptor.value
  }
  return meta as WireFrame
}

/** The frame carries its html: a loaded frame, or a copy made with it. */
export function carriesHtml(frame: WireFrame): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(frame, 'html')
  return (
    descriptor !== undefined &&
    ('value' in descriptor ? typeof descriptor.value === 'string' : residentSource(frame) !== undefined)
  )
}
