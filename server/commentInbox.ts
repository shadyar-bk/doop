import { canEditCanvas } from './access.ts'
import { createHash, randomUUID } from 'node:crypto'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { destination, type Recipient, type Assignment } from '../shared/commentInbox.ts'
import type { ElementComment, Frame } from '../shared/types.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { broadcast, edit, stored } from './actions/effects.ts'
import { loadedComment, loadedComments } from './actions/commentLog.ts'
import { store } from './store.ts'
import { htmlLoaded } from './frameHtml.ts'

type Registration = Recipient & { owner: string; canvas: string; until: number; incarnation: string }
const active = new Map<string, Registration>()
const ttl = 5 * 60_000

// Only the opaque digest reaches the canvas. A name, an OAuth credential or
// a transport connection cannot distinguish two conversations.
export function inboxId(owner: string, canvas: string, handle: string) {
  return createHash('sha256')
    .update(JSON.stringify([owner, canvas, handle]))
    .digest('base64url')
}
export function register(
  owner: string,
  canvas: string,
  handle: string,
  details: Omit<Recipient, 'id'>,
  now = Date.now(),
) {
  for (const [id, r] of active) if (r.until <= now) active.delete(id)
  const id = inboxId(owner, canvas, handle)
  const prev = active.get(id)
  if (!prev && (active.size >= 10000 || [...active.values()].filter((r) => r.owner === owner).length >= 256)) return
  if (
    prev &&
    (prev.kind !== details.kind ||
      prev.frame !== details.frame ||
      prev.element !== details.element ||
      prev.label !== details.label)
  )
    return
  const entry = prev ?? { ...details, id, owner, canvas, until: now + ttl, incarnation: randomUUID() }
  entry.until = now + ttl
  active.set(id, entry)
  return entry
}
export function renew(id: string, close = false) {
  const r = active.get(id)
  if (close || !r || r.until <= Date.now()) {
    active.delete(id)
    return
  }
  r.until = Date.now() + ttl
  return r
}

// A pin on a child belongs to the nearest registered ancestor. Refuse
// missing or duplicate IDs rather than silently expanding to a whole frame.
type Node = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']
// Frame metadata outlives unloaded pages. Never keep an unloaded document alive through the index.
type TargetIndex = { html: string; ids: Map<string, Element | null> }
const index = new WeakMap<Frame, WeakRef<TargetIndex>>()
function target(frame: Frame, id: string) {
  if (!htmlLoaded(frame)) return
  const html = frame.html
  let current = index.get(frame)?.deref()
  if (current?.html !== html) {
    const ids = new Map<string, Element | null>()
    const pending: Node[] = [parse(html, { sourceCodeLocationInfo: true })]
    while (pending.length) {
      const el = pending.pop()!
      if ('childNodes' in el) for (const child of el.childNodes) pending.push(child)
      if (!('attrs' in el)) continue
      const key = el.attrs.find((a) => a.name === DOOP_ATTR.id)?.value
      if (key) ids.set(key, ids.has(key) ? null : el)
    }
    current = { html, ids }
    index.set(frame, new WeakRef(current))
  }
  const found = current.ids.get(id)
  if (!found) return
  const path: string[] = []
  for (let node: Node | null = found; node && 'attrs' in node; node = node.parentNode) {
    const key = node.attrs.find((a) => a.name === DOOP_ATTR.id)?.value
    if (key) {
      if (!current.ids.get(key)) return
      path.push(key)
    }
  }
  return { path, found }
}
export function validScope(canvas: string, frame?: string, element?: string) {
  if (!frame) return !element
  const f = store.getFrame(frame)
  return !!f && f.canvasId === canvas && (!element || !!target(f, element))
}

export function candidates(
  c: ElementComment,
  owner: string,
  path: string[] | undefined,
  now = Date.now(),
): Recipient[] {
  const kind = destination(c)
  if (
    !kind ||
    c.routing?.lost ||
    c.authorKind !== 'user' ||
    c.fromUserId !== owner ||
    c.resolvedAt ||
    c.forAgent ||
    (c.elementId && !path)
  )
    return []
  let best = Infinity
  const matches: Recipient[] = []
  for (const r of active.values()) {
    if (r.owner !== owner || r.canvas !== c.canvasId || r.until <= now || (kind !== 'MCP' && kind !== r.kind)) continue
    if (r.frame && r.frame !== c.frameId) continue
    const rank = r.element ? (path?.indexOf(r.element) ?? -1) : r.frame ? 1e6 : 2e6
    if (rank < 0 || rank > best) continue
    if (rank < best) {
      matches.length = 0
      best = rank
    }
    matches.push({ id: r.id, label: r.label, kind: r.kind, frame: r.frame, element: r.element })
  }
  return matches
}
export function recipients(c: ElementComment, owner: string) {
  const frame = c.frameId ? store.getFrame(c.frameId) : undefined
  if (c.frameId && (!frame || frame.locked || frame.canvasId !== c.canvasId)) return []
  const path = c.elementId && frame && htmlLoaded(frame) ? target(frame, c.elementId)?.path : undefined
  return candidates(c, owner, path)
}
export function changeInbox(c: ElementComment, inbox?: Assignment) {
  if (inbox) edit(c).inbox = inbox
  else delete edit(c).inbox
  stored.saveComment(c)
  broadcast(c.canvasId, { type: 'comment', comment: c })
}
export function assign(c: ElementComment, recipient: Recipient) {
  changeInbox(c, {
    recipient,
    state: 'assigned',
    generation: randomUUID(),
    revision: c.frameId ? store.getFrame(c.frameId)?.updatedAt : undefined,
  })
}
export function pending(r: Registration) {
  return loadedComments(r.canvas).filter(
    (c) =>
      !c.resolvedAt &&
      (!c.frameId || store.getFrame(c.frameId)?.canvasId === c.canvasId) &&
      c.fromUserId === r.owner &&
      c.inbox?.recipient.id === r.id &&
      c.inbox.state !== 'answered' &&
      c.inbox.recipient.frame === r.frame &&
      c.inbox.recipient.element === r.element &&
      c.inbox.recipient.kind === r.kind &&
      c.inbox.recipient.label === r.label,
  )
}
function current(c: ElementComment, r: Registration, generation: string) {
  const a = c.inbox
  if (
    !a ||
    c.resolvedAt ||
    c.canvasId !== r.canvas ||
    c.fromUserId !== r.owner ||
    a.generation !== generation ||
    a.recipient.id !== r.id ||
    active.get(r.id) !== r ||
    r.until <= Date.now()
  )
    return false
  const { frame, element, label, kind } = a.recipient
  if (frame !== r.frame || element !== r.element || label !== r.label || kind !== r.kind) return false
  if (!c.frameId) return !frame && !element && !c.elementId
  const f = store.getFrame(c.frameId)
  if (!f || f.locked || f.canvasId !== c.canvasId || (frame && frame !== f.id)) return false
  return c.elementId ? !!target(f, c.elementId)?.path.includes(element ?? c.elementId) : !element
}
export function accept(c: ElementComment, r: Registration, generation: string, receipt: string) {
  const a = c.inbox
  if (!a || !current(c, r, generation) || a.state === 'answered') return false
  if (a.state === 'claimed') return a.receipt === receipt
  if (c.frameId && store.getFrame(c.frameId)?.updatedAt !== a.revision) return false
  changeInbox(c, { ...a, state: 'claimed', receipt })
  return true
}
export type Lease = { incarnation: string; commentId: string; generation: string; id: string; receipt: string }
export function claimed(lease: Lease) {
  const c = loadedComment(lease.commentId),
    r = active.get(lease.id)
  if (
    c &&
    r &&
    r.incarnation === lease.incarnation &&
    c.inbox?.state === 'claimed' &&
    c.inbox.receipt === lease.receipt &&
    current(c, r, lease.generation)
  )
    return c
}
export async function authorizeEdit(lease: Lease) {
  const c = claimed(lease)
  const canvas = c && store.getCanvas(c.canvasId)
  if (!canvas || !(await canEditCanvas(c.fromUserId, canvas))) throw new Error('Assignment unavailable.')
}
function editDigest(find: string, replace: string) {
  return createHash('sha256')
    .update(JSON.stringify([find, replace]))
    .digest('base64url')
}
export function recordInboxEdit(lease: Lease, find: string, replace: string, applied: number) {
  const c = loadedComment(lease.commentId)
  if (!c || c.inbox?.generation !== lease.generation) return
  edit(c).routing = { ...c.routing, applied, editDigest: editDigest(find, replace) }
  stored.saveComment(c)
  broadcast(c.canvasId, { type: 'comment', comment: c })
}
export function permitsEdit(frame: Frame, lease: Lease, find: string, replace: string, revision?: number) {
  const c = claimed(lease)
  if (!c || c.frameId !== frame.id || revision === undefined || revision !== c.inbox?.revision) return false
  if (c.routing?.editDigest === editDigest(find, replace)) return false
  const at = frame.html.indexOf(find)
  if (!find || find === replace || at < 0 || at !== frame.html.lastIndexOf(find)) return false
  if (!c.elementId) return true
  const el = target(frame, c.elementId)?.found
  if (!el || /[<>]/.test(replace) || ['style', 'script'].includes(el.tagName)) return false
  // Keep the anchor and the surrounding document intact. Only direct text or
  // the contents of a quoted style/class attribute can be replaced.
  const end = at + find.length
  if (
    el.childNodes.some(
      (n) =>
        n.nodeName === '#text' &&
        n.sourceCodeLocation &&
        n.sourceCodeLocation.startOffset <= at &&
        n.sourceCodeLocation.endOffset >= end,
    )
  )
    return true
  if (/["']/.test(replace)) return false
  return ['style', 'class'].some((key) => {
    const loc = el.sourceCodeLocation?.attrs?.[key]
    if (!loc) return false
    const attr = frame.html.slice(loc.startOffset, loc.endOffset)
    const start = attr.match(/^[^=]+=\s*(["'])/)?.[0]
    return !!start && at >= loc.startOffset + start.length && end < loc.endOffset && attr.endsWith(start.slice(-1))
  })
}
