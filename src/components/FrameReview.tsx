import { destination } from '../../shared/commentInbox'
import { CommentInbox, showSavedRequest } from './CommentInbox'
import { authClient } from '../lib/auth'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { canvasPages, framePageId } from '../../shared/pages'
import { isApproved } from '../../shared/frameStatuses'
import { reviewRevision } from '../../shared/reviewRevision'
import type { Frame } from '../../shared/types'
import { api } from '../lib/api'
import { setFramesStatus, useFrameStatuses } from '../lib/frameApproval'
import { useComposedFrame } from '../lib/frameCompose'
import { useFrameSaves } from '../lib/frameSaves'
import {
  position,
  visibleBounds,
  highlighted,
  renderedChanges,
  reviewGroups,
  type ReviewDesign,
  type ReviewGroup,
} from '../lib/frameReview'
import { showFrames } from '../lib/ws'
import { frameHtmlReady } from '../lib/pages'
import { canApproveOpenCanvas, canCommentOpenCanvas, canEditOpenCanvas, useStore } from '../lib/store'
import { Pressable } from './ui/pressable'
import { Input } from './ui/input'
import { CommentComposer } from './CommentPopovers'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { BarPill, barPillIconBtn } from './TopBar'
import { Button } from './ui/button'
import { ChevronLeftIcon, ChevronRightIcon, MinusIcon, PlusIcon } from './ui/icons'
import { Modal, ModalTitle } from './ui/modal'

type ApprovalCopy = ReviewDesign & { approvedBy: string; approvedAt: number }

interface Props {
  id: string
  queue: string[]
  readOnly: boolean
  onSelect: (id: string) => void
  onClose: () => void
}

type Draft = { reply: string; target?: Anchor; text: string; failed?: boolean; busy?: boolean }
type Progress = {
  selected?: number
  occurrences?: Record<number, number>
  viewed?: Set<number>
  error?: boolean
  saving?: boolean
  drafts?: Record<string, Draft | undefined>
  fallback?: Record<string, string>
}
type Visit = { progress: Progress; update: (change: (p: Progress) => Progress) => void }
const VisitContext = createContext<Visit | null>(null)
const blank: Progress = {}

/** Keep the editor mounted under a modal so review never changes page,
 * selection, camera or panel state. */
export function FrameReview({ id, queue, readOnly, onSelect, onClose }: Props) {
  const frame = useStore((s) => s.canvas?.frames.find((f) => f.id === id))
  const page = useStore(
    (s) => s.canvas && frame && canvasPages(s.canvas).find((p) => p.id === framePageId(s.canvas!, frame))?.name,
  )
  const canvas = useStore((s) => s.canvas?.name)
  useEffect(() => showFrames([id]), [id])
  const waiting = useStore((s) => !frameHtmlReady(s, id) || !!s.streams[id])
  const pending = useFrameSaves((s) => !!s.pending[id])
  const canApprove = useStore(canApproveOpenCanvas)
  const { html } = useComposedFrame(frame?.html ?? '')
  const { width = 0, height = 0 } = frame ?? {}
  const revision = useMemo(() => reviewRevision(html, width, height), [html, width, height])
  // An element stamp advances the write version, but does not invalidate reading progress.
  // Approval always uses the original, unmodified revision above.
  const reading = useMemo(() => {
    const clean = html.replace(/ data-doop-id="[a-z0-9]{6}"/g, '')
    return clean === html ? revision : reviewRevision(clean, width, height)
  }, [html, revision, width, height])
  const key = JSON.stringify([id, frame?.width, frame?.height, frame?.approval?.approvedAt, reading])
  const [visits, setVisits] = useState<Record<string, Progress>>({})
  const visit: Visit = {
    progress: visits[key] ?? blank,
    update: (change) => setVisits((all) => ({ ...all, [key]: change(all[key] ?? blank) })),
  }
  const index = queue.indexOf(id)
  if (!frame || index < 0) return null
  return (
    <Modal
      onClose={onClose}
      showClose={false}
      aria-describedby={undefined}
      className="flex h-dvh max-h-dvh max-w-none flex-col gap-2 rounded-none bg-canvas p-2 sm:gap-3 sm:p-3.5 sm:max-h-dvh"
      onKeyDown={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
      onCut={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <header className="grid grid-cols-[1fr_auto] items-center gap-2 sm:grid-cols-[1fr_minmax(0,1fr)_1fr]">
        <div className="hidden min-w-0 gap-2 sm:flex">
          {[canvas, page].map((name, i) => (
            <BarPill key={i} className="px-3">
              <span className="truncate">{name}</span>
            </BarPill>
          ))}
        </div>
        <BarPill className="justify-self-center">
          <Button
            variant="bare"
            className={barPillIconBtn}
            aria-label="Previous frame"
            disabled={!index}
            onClick={() => onSelect(queue[index - 1]!)}
          >
            <ChevronLeftIcon />
          </Button>
          <ModalTitle className="truncate px-1 text-label">{frame.name}</ModalTitle>
          <Button
            variant="bare"
            className={barPillIconBtn}
            aria-label="Next frame"
            disabled={index === queue.length - 1}
            onClick={() => onSelect(queue[index + 1]!)}
          >
            <ChevronRightIcon />
          </Button>
        </BarPill>
        <Button className="justify-self-end" onClick={onClose}>
          Canvas
        </Button>
      </header>
      {waiting || pending ? (
        <p role="status" className="m-auto">
          Waiting for the saved frame…
        </p>
      ) : (
        <VisitContext.Provider value={visit}>
          <SavedReview
            key={JSON.stringify([id, frame.updatedAt, frame.width, frame.height, revision])}
            frame={frame}
            html={html}
            revision={revision}
            allowed={!readOnly && canApprove}
            onClose={onClose}
          />
        </VisitContext.Provider>
      )}
    </Modal>
  )
}

function SavedReview({
  frame,
  html,
  revision,
  allowed,
  onClose,
}: {
  frame: Frame
  html: string
  revision: string
  allowed: boolean
  onClose: () => void
}) {
  const signed = isApproved(frame.approval)
  const [previous, setPrevious] = useState<ApprovalCopy | null>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let live = true
    api
      .approvalSnapshot(frame.id)
      .then((result) => {
        if (!live) return
        if (result.updatedAt === frame.updatedAt) setPrevious(result.snapshot)
        else setFailed(true)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [frame.id, frame.updatedAt, attempt])
  const design = useMemo(() => ({ html, width: frame.width, height: frame.height }), [html, frame.width, frame.height])
  const groups = useMemo(() => (previous === undefined ? [] : reviewGroups(previous, design)), [previous, design])
  const { progress, update } = useContext(VisitContext)!
  const { selected, viewed = new Set<number>(), saving, error } = progress
  // Cache paths only. A change of step destroys the preview documents.
  const [scans] = useState(() => new Map<string, Located[]>())
  const [wipe, setWipe] = useState(false)
  const status = useFrameStatuses().find((s) => s.category === 'approved')
  const mayApprove = allowed && !signed && !!status
  const frames = useStore((s) => s.canvas?.frames)
  const targets = useMemo(() => new Map(frames?.map((f) => [f.id, f.name])), [frames])
  if (failed)
    return (
      <div className="m-auto">
        Couldn’t load the comparison.{' '}
        <Button
          onClick={() => {
            setFailed(false)
            retry(attempt + 1)
          }}
        >
          Try again
        </Button>
      </div>
    )
  if (previous === undefined)
    return (
      <p role="status" className="m-auto">
        Loading comparison…
      </p>
    )
  const step = groups.length <= 1 ? 0 : selected !== undefined && groups[selected] ? selected : -1
  const group = groups[step]
  const summary = groups.length === 0
  const go = (i: number) => {
    update((p) => ({ ...p, selected: i, viewed: i < 0 ? p.viewed : new Set(p.viewed).add(i) }))
  }
  async function approve() {
    if (!status || !mayApprove || saving) return
    update((p) => ({ ...p, saving: true, error: false }))
    const saved = await setFramesStatus([frame], status, { html, revision })
    if (saved) {
      useStore.getState().pushNotice(`${frame.name} approved`)
      onClose()
    } else {
      update((p) => ({ ...p, saving: false, error: true }))
    }
  }
  return (
    <>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {previous && (
          <BarPill>
            <Button
              variant="bare"
              size="sm"
              aria-pressed={!wipe}
              className="aria-pressed:bg-paper-deep aria-pressed:text-ink"
              onClick={() => setWipe(false)}
            >
              Side by side
            </Button>
            <Button
              variant="bare"
              size="sm"
              aria-pressed={wipe}
              className="aria-pressed:bg-paper-deep aria-pressed:text-ink"
              onClick={() => setWipe(true)}
            >
              Wipe
            </Button>
          </BarPill>
        )}
        {mayApprove && (
          <Button size="sm" disabled={saving} onClick={approve}>
            Approve frame
          </Button>
        )}
        {error && <span role="alert">Approval failed. Refresh the saved version and try again.</span>}
      </div>
      <Comparison
        navigation={
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            {group && step > 0 && <Button onClick={() => go(step - 1)}>Back</Button>}
            {group && groups.length > 1 && step < groups.length - 1 && (
              <Button onClick={() => go(-1)}>All changes</Button>
            )}
            {group || summary ? (
              <Button
                variant="primary"
                onClick={() => (step + 1 < groups.length ? go(step + 1) : groups.length > 1 ? go(-1) : onClose())}
              >
                {step + 1 < groups.length ? 'Next' : groups.length > 1 ? 'All changes' : 'Back to canvas'}
              </Button>
            ) : (
              <Button
                variant="primary"
                onClick={() =>
                  go(
                    Math.max(
                      0,
                      groups.findIndex((_, i) => !viewed.has(i)),
                    ),
                  )
                }
              >
                {!viewed.size ? 'Review changes' : viewed.size === groups.length ? 'Revisit changes' : 'Continue'}
              </Button>
            )}
          </div>
        }
        scans={scans}
        step={step}
        key={step}
        previous={previous}
        current={design}
        group={group}
        wipe={wipe}
        frame={frame}
      >
        {summary ? (
          <div className="p-3" role="status">
            <strong>{previous ? 'No design changes since approval' : 'Review the saved frame'}</strong>
            <p>
              {previous
                ? signed
                  ? 'The saved design matches the approval copy.'
                  : 'The saved design matches the approval copy. This frame is still awaiting review.'
                : 'No exact approval copy is available. Check the entire saved frame.'}
            </p>
          </div>
        ) : group ? (
          <>
            <div className="flex items-center justify-between gap-2 p-3">
              <strong className="truncate">
                {group.label}
                {group.links > 1 && ' · ' + group.links + ' links'}
              </strong>
              {(!group.locate || groups.length > 1) && (
                <span className="shrink-0 text-label text-ink-soft">
                  Change {step + 1} of {groups.length}
                </span>
              )}
            </div>
            <div className="max-h-[15dvh] overflow-auto border-t border-line">
              {group.values ? (
                <ValueDiff values={group.values} />
              ) : (
                <div className="p-3 break-words">
                  {group.detail}
                  {group.links > 0 && <Destinations group={group} targets={targets} />}
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="max-h-[28dvh] overflow-auto">
            <h2 className="p-3 font-semibold">
              {groups.length} changes since approval · {viewed.size} viewed
            </h2>
            {groups.map((g, i) => (
              <Pressable
                key={i}
                onClick={() => go(i)}
                className="flex w-full items-center gap-3 border-t border-line p-3 text-left hover:bg-sub"
              >
                <span className="text-ink-soft">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate">
                  {g.label} · {g.values?.join(' → ') ?? g.detail}
                </span>
                {viewed.has(i) && <span className="text-label text-ink-soft">Viewed</span>}
                <ChevronRightIcon />
              </Pressable>
            ))}
          </div>
        )}
      </Comparison>
    </>
  )
}

function ValueDiff({ values }: { values: [string, string] }) {
  const words = values.map((v) => v.split(/(\s+)/))
  const [a, b] = words as [string[], string[]]
  let start = 0,
    end = 0
  while (start < a.length && a[start] === b[start]) start++
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++
  return (
    <div className="grid grid-cols-2 divide-x divide-line">
      {words.map((parts, i) => (
        <div key={i} className="p-3 [overflow-wrap:anywhere]">
          <div className="mb-1 text-label text-ink-soft">{i ? 'Now' : 'Previously'}</div>
          {parts.slice(0, start).join('')}
          <mark className={i ? 'bg-brand/25 text-ink' : 'bg-warning/25 text-ink'}>
            {parts.slice(start, parts.length - end).join('')}
          </mark>
          {parts.slice(parts.length - end).join('')}
        </div>
      ))}
    </div>
  )
}

function Destinations({
  group,
  targets,
  compact,
}: {
  group: ReviewGroup
  targets: Map<string, string>
  compact?: boolean
}) {
  function name(id?: string) {
    if (id === undefined) return '—'
    return group.frameTarget && targets.has(id) ? `${targets.get(id)} (${id})` : id || '(empty)'
  }
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2 break-all">
      {!compact && 'Previously'} <strong>{name(group.from)}</strong> → {!compact && 'Now'}{' '}
      <strong>{name(group.to)}</strong>
      {!compact && group.frameTarget && group.to && (
        <span className="ml-auto text-label">
          {targets.has(group.to) ? '✓ Destination found' : 'Destination missing'}
        </span>
      )}
    </span>
  )
}

type Anchor = {
  bounds: ReturnType<typeof visibleBounds>
  selector: string
  elementId?: string
  snippet: string
  x: number
  y: number
  elementOrigin: { x: number; y: number }
}

function resolveAnchor(doc?: Document, selector?: string): Anchor | undefined {
  const el = selector && doc?.querySelector(selector)
  if (!el) return undefined
  const path: string[] = []
  for (let node: Element | null = el; node && node !== el.ownerDocument.documentElement; node = node.parentElement) {
    let n = 1
    for (let p = node.previousElementSibling; p; p = p.previousElementSibling) if (p.tagName === node.tagName) n++
    path.unshift(node.localName + ':nth-of-type(' + n + ')')
  }
  const r = el.getBoundingClientRect()
  const bounds = visibleBounds(el)
  return {
    bounds,
    selector: path.join(' > '),
    elementId: el.getAttribute(DOOP_ATTR.id) ?? undefined,
    snippet: el.outerHTML.slice(0, 400),
    x: bounds ? (bounds.left + bounds.right) / 2 : r.x + r.width / 2,
    y: bounds ? (bounds.top + bounds.bottom) / 2 : r.y + r.height / 2,
    elementOrigin: { x: r.x, y: r.y },
  }
}

type Located = { before?: string; after?: string; reason: string }
function Comparison({
  scans,
  step,
  previous,
  current,
  group,
  wipe,
  frame,
  children,
  navigation,
}: {
  scans: Map<string, Located[]>
  step: number
  previous: ApprovalCopy | null
  current: ReviewDesign
  group?: ReviewGroup
  wipe: boolean
  frame: Frame
  children: React.ReactNode
  navigation: React.ReactNode
}) {
  const area = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [divider, setDivider] = useState(50)
  const [zoom, setZoom] = useState<number | 'fit'>()
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [documents, setDocuments] = useState<{ old?: Document; now?: Document }>({})
  const [found, setFound] = useState<Located[]>()
  const { progress, update } = useContext(VisitContext)!
  const count = found?.length ?? Math.max(group?.after.length ?? 0, group?.before.length ?? 0)
  const which = Math.min(progress.occurrences?.[step] ?? 0, Math.max(0, count - 1))
  const setWhich = (index: number) => update((p) => ({ ...p, occurrences: { ...p.occurrences, [step]: index } }))
  const drag = useRef<{ x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const el = area.current!
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // Explicit text and link targets can move after the first layout too.
  useEffect(() => {
    let pending = 0
    const refresh = () => {
      if (pending) return
      pending = requestAnimationFrame(() => {
        pending = 0
        scans.clear()
        setDocuments((d) => ({ ...d }))
      })
    }
    const docs = [documents.old, documents.now].filter((doc): doc is Document => !!doc)
    for (const doc of docs) {
      doc.fonts?.addEventListener('loadingdone', refresh)
      doc.addEventListener('load', refresh, true)
    }
    return () => {
      cancelAnimationFrame(pending)
      for (const doc of docs) {
        doc.fonts?.removeEventListener('loadingdone', refresh)
        doc.removeEventListener('load', refresh, true)
      }
    }
  }, [documents.old, documents.now, scans])
  const locate = previous && group?.locate
  useEffect(() => {
    const { old, now } = documents
    if (!locate || !old || !now) return
    let cancelled = false
    void Promise.all([old.fonts?.ready, now.fonts?.ready]).then(() => {
      if (cancelled || !old.defaultView || !now.defaultView || !old.body || !now.body) return
      let changes = scans.get(locate)
      if (!changes) {
        changes = renderedChanges(old, now, group?.knownText).map((c) => ({
          before: c.before && position(c.before),
          after: c.after && position(c.after),
          reason: c.reason,
        }))
        if (changes.length) scans.set(locate, changes)
      }
      setFound(changes)
    })
    return () => {
      cancelled = true
    }
  }, [documents, locate, group?.knownText, scans])
  const stacked = !!previous && !wipe && size.width < 640
  const pair = !!previous && !wipe
  const w = Math.max(1, pair && !stacked ? (size.width - 16) / 2 : size.width)
  const h = Math.max(1, (stacked ? (size.height - 12) / 2 : size.height) - 28)
  const width = Math.max(1, current.width, previous?.width ?? 0),
    height = Math.max(1, current.height, previous?.height ?? 0)
  const hit = found?.[which]
  const target = useMemo(
    () => resolveAnchor(documents.now, hit?.after ?? group?.after[which]),
    [documents, hit, group, which],
  )
  const original = useMemo(
    () => resolveAnchor(documents.old, hit?.before ?? group?.before[which]),
    [documents, hit, group, which],
  )
  const focus = target?.bounds ? target : original?.bounds ? original : undefined
  const fit = Math.min(1, w / width, h / height)
  const scale = zoom === 'fit' ? fit : (zoom ?? (focus ? Math.min(1.35, Math.max(0.8, w / width)) : fit))
  const reset = (v?: 'fit') => {
    setZoom(v)
    setPan({ x: 0, y: 0 })
  }
  function screen(design: ReviewDesign, old: boolean) {
    const candidate = old ? original : target
    const point = candidate?.bounds ? candidate : undefined
    const center = wipe ? focus : (point ?? focus)
    const offset = (length: number, space: number, center: number, shift: number) => {
      const edge = space - length * scale
      return edge >= 0 ? edge / 2 : Math.max(edge, Math.min(0, space / 2 - center * scale + shift))
    }
    const x = offset(wipe ? width : design.width, w, center?.x ?? width / 2, pan.x)
    const y = offset(wipe ? height : design.height, h, center?.y ?? height / 2, pan.y)
    const selectors = (old ? group?.before : group?.after) ?? []
    const title = old ? 'Last approval' : 'Current version'
    return (
      <div
        key={title}
        className="absolute overflow-hidden"
        style={{
          left: !old && pair && !stacked ? w + 16 : 0,
          top: !old && stacked ? h + 40 : 0,
          width: w,
          height: h + 28,
        }}
      >
        <div
          className={
            'h-7 truncate text-label ' + (old ? 'text-warning-ink' : wipe ? 'text-right text-brand' : 'text-brand')
          }
        >
          {title}
          {old && !wipe && ' · ' + previous!.approvedBy}
        </div>
        <div
          className="relative overflow-hidden"
          style={{
            height: h,
            clipPath: wipe
              ? old
                ? 'inset(0 ' + (100 - divider) + '% 0 0)'
                : 'inset(0 0 0 ' + divider + '%)'
              : undefined,
          }}
        >
          <iframe
            title={title}
            tabIndex={-1}
            sandbox="allow-same-origin"
            className="pointer-events-none origin-top-left border-0 bg-white"
            style={{
              width: design.width,
              height: design.height,
              transform: 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')',
            }}
            srcDoc={highlighted(design.html, selectors, old)}
            onLoad={(e) => {
              // Read geometry only. Scripts, navigation of the parent and forms stay sandboxed.
              const doc = e.currentTarget.contentDocument
              if (!doc) return
              setDocuments((d) => ({ ...d, [old ? 'old' : 'now']: doc }))
            }}
          />
          {point?.bounds && (
            <div
              aria-hidden="true"
              data-review-focus
              className="pointer-events-none absolute rounded-control"
              style={{
                left: x + point.bounds.left * scale - 3,
                top: y + point.bounds.top * scale - 3,
                width: Math.max(8, (point.x - point.bounds.left) * 2 * scale + 6),
                height: Math.max(8, (point.y - point.bounds.top) * 2 * scale + 6),
                border: '2px solid ' + (old ? '#f58a43' : '#0177d3'),
                boxShadow: '0 0 0 1px #fff9',
              }}
            />
          )}
        </div>
      </div>
    )
  }
  return (
    <>
      <div
        ref={area}
        className="relative mx-auto min-h-36 w-full max-w-6xl flex-1 touch-none cursor-grab select-none overflow-hidden active:cursor-grabbing"
        onPointerDown={(e) => {
          if (e.target instanceof HTMLInputElement) return
          drag.current = { x: e.clientX - pan.x, y: e.clientY - pan.y }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (drag.current) setPan({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y })
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
        onWheel={(e) => setPan((p) => ({ x: p.x - e.deltaX, y: p.y - e.deltaY }))}
      >
        {previous && screen(previous, true)}
        {screen(current, false)}
        {wipe && (
          <>
            <div
              className="pointer-events-none absolute inset-y-7 w-0.5 bg-white shadow-ring"
              style={{ left: divider + '%' }}
            >
              <span className="absolute top-1/2 -translate-x-1/2 rounded-full bg-white p-2 text-black">↔</span>
            </div>
            <Input
              variant="bare"
              inputSize="auto"
              aria-label="Reveal previous version"
              type="range"
              min="0"
              max="100"
              value={divider}
              onChange={(e) => setDivider(Number(e.target.value))}
              style={{ clipPath: 'inset(0 calc(' + (100 - divider) + '% - 22px) 0 calc(' + divider + '% - 22px))' }}
              className="absolute inset-x-0 top-7 h-[calc(100%-28px)] w-full touch-none cursor-ew-resize opacity-0 focus-visible:opacity-80"
            />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {count > 0 && documents.now && documents.old && !focus && (
          <span role="status">No visible target · showing the full frame</span>
        )}
        {found && (
          <span role="status" className="text-label">
            {found[which]
              ? 'Change · ' + found[which].reason.replaceAll('-', ' ')
              : 'No visible target found · showing the full frame'}
          </span>
        )}
        {count > 1 && (
          <BarPill>
            <Button
              variant="bare"
              size="sm"
              aria-label="Previous occurrence"
              disabled={!which}
              onClick={() => {
                setWhich(which - 1)
                reset()
              }}
            >
              ‹
            </Button>
            {which + 1} / {count}
            <Button
              variant="bare"
              size="sm"
              aria-label="Next occurrence"
              disabled={which === count - 1}
              onClick={() => {
                setWhich(which + 1)
                reset()
              }}
            >
              ›
            </Button>
          </BarPill>
        )}
        <BarPill>
          <Button
            variant="bare"
            className={barPillIconBtn}
            aria-label="Zoom out"
            onClick={() => setZoom(Math.max(fit, scale / 1.25))}
          >
            <MinusIcon />
          </Button>
          <span className="text-label">{Math.round(scale * 100)}%</span>
          <Button
            variant="bare"
            className={barPillIconBtn}
            aria-label="Zoom in"
            onClick={() => setZoom(Math.min(5, scale * 1.25))}
          >
            <PlusIcon />
          </Button>
          <Button variant="bare" size="sm" onClick={() => reset('fit')}>
            Fit frame
          </Button>
          {focus && (
            <Button variant="bare" size="sm" onClick={() => reset()}>
              Focus
            </Button>
          )}
        </BarPill>
      </div>
      <section className="mx-auto w-full max-w-3xl rounded-pill bg-surface shadow-float">
        {children}
        {group || step === 0 ? (
          <ReviewComments slot={step + '-' + which} key={which} frame={frame} target={target} navigation={navigation} />
        ) : (
          <div className="flex border-t border-line p-3">{navigation}</div>
        )}
      </section>
    </>
  )
}

function ReviewComments({
  frame,
  target,
  navigation,
  slot,
}: {
  frame: Frame
  target?: Anchor
  navigation: React.ReactNode
  slot: string
}) {
  const comments = useStore((s) => s.comments)
  const user = authClient.useSession().data?.user.id
  const canAssign = useStore(canEditOpenCanvas)
  function assignment(c: (typeof comments)[number]) {
    if (c.authorKind === 'user' && !c.resolvedAt && !c.forAgent && destination(c))
      return <CommentInbox comment={c} canAssign={canAssign && !!user && user === c.fromUserId} />
  }
  const canComment = useStore(canCommentOpenCanvas)
  const { progress, update } = useContext(VisitContext)!
  const draft = progress.drafts?.[slot]
  const { reply, busy, failed } = draft ?? {}
  function write(value: Draft | undefined) {
    update((p) => ({ ...p, drafts: { ...p.drafts, [slot]: value } }))
  }
  function start(reply: string) {
    if (!draft) write({ reply, target, text: '' })
  }
  const replies = useMemo(() => {
    const byRoot = new Map<string, typeof comments>()
    for (const c of comments)
      if (c.parentId) {
        const rows = byRoot.get(c.parentId) ?? []
        rows.push(c)
        byRoot.set(c.parentId, rows)
      }
    for (const rows of byRoot.values()) rows.reverse()
    return byRoot
  }, [comments])
  const roots = comments.filter(
    (c) =>
      c.frameId === frame.id &&
      !c.parentId &&
      (c.id === progress.fallback?.[slot] ||
        (target ? !!target.elementId && c.elementId === target.elementId : !c.elementId)),
  )
  async function post(text: string, mentions: string[]) {
    if (busy || !canComment || !draft) return
    write({ ...draft, busy: true, failed: false, text })
    try {
      if (draft.reply) showSavedRequest(await api.replyComment(draft.reply, text, mentions))
      else {
        const saved = await api.addComment(frame.id, {
          ...(draft.target ?? { selector: 'body', snippet: '', x: frame.width / 2, y: frame.height / 2 }),
          text,
          mentions,
        })
        showSavedRequest(saved)
        if (draft.target && !saved.elementId) {
          update((p) => ({ ...p, fallback: { ...p.fallback, [slot]: saved.id } }))
          useStore.getState().pushNotice('Comment saved on ' + frame.name + ' because the element could not be found.')
        }
      }
      write(undefined)
    } catch {
      write({ ...draft, text, failed: true, busy: false })
    }
  }

  return (
    <div className="relative border-t border-line p-2 text-label">
      <div className="max-h-[13dvh] overflow-auto empty:hidden not-empty:mb-2">
        {roots.map((c) => (
          <div key={c.id} className="p-1">
            <div className="flex items-center justify-between">
              <b>
                {c.from}
                {c.resolvedAt ? ' · Resolved' : ''}
              </b>
              {canComment && !c.resolvedAt && (
                <Button size="sm" variant="bare" disabled={!!draft} onClick={() => start(c.id)}>
                  Reply
                </Button>
              )}
            </div>
            <p className="break-words">{c.text}</p>
            {assignment(c)}
            {replies.get(c.id)?.map((r) => (
              <div key={r.id} className="pl-3 break-words">
                <b>{r.from}</b> {r.text}
                {assignment(r)}
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {canComment && (
          <Button size="sm" variant="ghost" disabled={!!draft} onClick={() => start('')}>
            {target ? 'Comment' : 'Comment on frame'}
          </Button>
        )}
        {navigation}
      </div>
      {canComment && draft && (
        <div className="absolute bottom-full left-2 z-10 max-h-[50dvh] overflow-auto rounded-pill bg-surface shadow-pop">
          {failed && <p role="alert">Couldn’t send. Try again.</p>}
          <CommentComposer
            key={reply}
            initialText={draft.text}
            busy={busy}
            onDraft={(text) => write({ ...draft, text })}
            placeholder={reply ? 'Reply…' : 'Add a comment…'}
            onSubmit={post}
            onCancel={() => {
              if (!busy) write(undefined)
            }}
          />
        </div>
      )}
    </div>
  )
}
