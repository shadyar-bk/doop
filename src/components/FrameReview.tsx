import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { canvasPages, framePageId } from '../../shared/pages'
import { isApproved } from '../../shared/frameStatuses'
import { reviewRevision } from '../../shared/reviewRevision'
import type { Frame } from '../../shared/types'
import { api } from '../lib/api'
import { setFramesStatus, useFrameStatuses } from '../lib/frameApproval'
import { useComposedFrame } from '../lib/frameCompose'
import { useFrameSaves } from '../lib/frameSaves'
import { highlighted, reviewGroups, type ReviewDesign, type ReviewGroup } from '../lib/frameReview'
import { showFrames } from '../lib/ws'
import { frameHtmlReady } from '../lib/pages'
import { canApproveOpenCanvas, useStore } from '../lib/store'
import { FrameApprovalBadge } from './FrameApproval'
import { BarPill, barPillIconBtn } from './TopBar'
import { Button } from './ui/button'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, MinusIcon, PlusIcon, XIcon } from './ui/icons'
import { Modal, ModalTitle } from './ui/modal'

type ApprovalCopy = ReviewDesign & { approvedBy: string; approvedAt: number }

interface Props {
  id: string
  queue: string[]
  readOnly: boolean
  onSelect: (id: string) => void
  onClose: () => void
}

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
  const revision = useMemo(() => reviewRevision(html), [html])
  const index = queue.indexOf(id)
  if (!frame || index < 0) return null
  return (
    <Modal
      onClose={onClose}
      showClose={false}
      aria-describedby={undefined}
      className="flex h-dvh max-h-dvh max-w-none flex-col gap-4 rounded-none bg-canvas p-3.5 sm:max-h-dvh"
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
          <XIcon /> Exit review
        </Button>
      </header>
      {waiting || pending ? (
        <p role="status" className="m-auto">
          Waiting for the saved frame…
        </p>
      ) : (
        <SavedReview
          key={JSON.stringify([id, frame.updatedAt, frame.width, frame.height, revision])}
          frame={frame}
          html={html}
          revision={revision}
          allowed={!readOnly && canApprove}
          onClose={onClose}
        />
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
  const [step, setStep] = useState(-1)
  const [compare, setCompare] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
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
  const overview = step < 0
  const confirm = step === groups.length
  const group = groups[step]
  const showBoth = previous && (overview || compare || (group && (!group.links || !group.after.length)))
  const links = groups.reduce((n, g) => n + g.links, 0)
  const allChanged = groups.every((g) => g.from !== undefined && g.to !== undefined)
  const summary = !previous
    ? 'Review the saved frame'
    : signed
      ? 'Compare with the last sign-off'
      : allChanged
        ? `${linkCount(links)} changed destination`
        : `${groups.length} review ${groups.length === 1 ? 'group' : 'groups'}`
  const go = (i: number) => {
    setStep(i)
    setCompare(false)
    setError(false)
  }
  async function approve() {
    if (!status || !mayApprove || saving || !confirm) return
    setSaving(true)
    const saved = await setFramesStatus([frame], status, { html, revision })
    if (saved) {
      useStore.getState().pushNotice(`${frame.name} approved`)
      onClose()
    } else {
      setSaving(false)
      setError(true)
    }
  }
  return (
    <>
      <Screens
        frame={frame}
        current={design}
        previous={showBoth ? previous : null}
        groups={overview ? groups : group ? [group] : []}
      />
      <section className="mx-auto mb-1 max-h-[50dvh] w-full max-w-[716px] shrink-0 overflow-auto rounded-card bg-surface text-body shadow-modal sm:mb-9">
        <div className="p-4" aria-live="polite">
          <div className="flex justify-between gap-3 font-semibold">
            <span className="break-words">
              {overview
                ? summary
                : confirm
                  ? mayApprove
                    ? `Approve ${frame.name}?`
                    : 'Review complete'
                  : group!.label + (group!.links ? ' · ' + linkCount(group!.links) : '')}
            </span>
            {group && (
              <span className="shrink-0 text-label text-ink-soft">
                Group {step + 1} of {groups.length}
              </span>
            )}
          </div>
          <p className="mt-1 break-words text-ink-soft">
            {overview
              ? !previous
                ? groups[0]!.detail
                : links
                  ? 'Orange marks previous links. Blue marks current links.'
                  : 'Compare the last approval with the saved version at the same scale.'
              : confirm
                ? `${links ? linkCount(links) + ' · ' : ''}${groups.length} of ${groups.length} groups checked. ${mayApprove ? 'Approval applies only to this saved version.' : signed ? 'This comparison does not change the existing sign-off.' : 'You can review this frame without approving it.'}`
                : group!.detail}
          </p>
          {error && (
            <p role="alert" className="mt-2 text-warning-ink">
              Approval failed. Check the latest saved version and try again.
            </p>
          )}
        </div>
        {group?.links ? (
          <div className="border-t border-line p-4">
            <Destinations group={group} targets={targets} />
          </div>
        ) : null}
        {confirm && (
          <div className="max-h-[20dvh] overflow-auto">
            {groups.map((g, i) => (
              <Button
                key={i}
                variant="bare"
                disabled={saving}
                className="h-auto w-full justify-start whitespace-normal rounded-none border-t-line py-3 text-left"
                onClick={() => go(i)}
              >
                <CheckIcon />
                <span className="max-w-40 truncate font-semibold">{g.label}</span>
                {g.links > 0 && (
                  <>
                    <Destinations group={g} targets={targets} compact />
                    <span className="ml-auto shrink-0">{linkCount(g.links)}</span>
                  </>
                )}
                <ChevronRightIcon className="ml-auto" />
              </Button>
            ))}
          </div>
        )}
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line p-4">
          {overview ? (
            <>
              <Button className="mr-auto" onClick={onClose}>
                Back to canvas
              </Button>
              <Button variant="primary" onClick={() => go(0)}>
                Review {groups.length} {groups.length === 1 ? 'group' : 'groups'}
              </Button>
            </>
          ) : confirm ? (
            <>
              <Button className="mr-auto" onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={saving} onClick={() => go(-1)}>
                Review again
              </Button>
              {mayApprove && (
                <Button variant="primary" disabled={saving || error} onClick={() => void approve()}>
                  {saving ? 'Approving…' : 'Approve frame'}
                </Button>
              )}
            </>
          ) : (
            <>
              {previous && group!.links > 0 && !!group!.after.length && (
                <Button className="mr-auto" onClick={() => setCompare(!compare)}>
                  {compare ? 'Current version' : 'Compare screens'}
                </Button>
              )}
              <Button onClick={() => go(step - 1)}>Back</Button>
              <Button variant="primary" onClick={() => go(step + 1)}>
                Check &amp; next
              </Button>
            </>
          )}
        </footer>
      </section>
    </>
  )
}

function linkCount(count: number) {
  return `${count} ${count === 1 ? 'link' : 'links'}`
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

function Screens({
  frame,
  previous,
  current,
  groups,
}: {
  frame: Frame
  previous: ApprovalCopy | null
  current: ReviewDesign
  groups: ReviewGroup[]
}) {
  const area = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [zoom, setZoom] = useState(1)
  useLayoutEffect(() => {
    const el = area.current!
    const resize = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const stacked = size.width < 640 && !!previous
  const gap = stacked ? 16 : 48
  const width = Math.max(current.width, previous?.width ?? 0, 1)
  const height = Math.max(current.height, previous?.height ?? 0, 1)
  const scale =
    Math.max(
      0.001,
      Math.min(
        1,
        (size.width - 16 - (previous && !stacked ? gap : 0)) / (width * (previous && !stacked ? 2 : 1)),
        (size.height - (stacked ? gap + 64 : 32)) / (height * (stacked ? 2 : 1)),
      ),
    ) * zoom
  function screen(design: ReviewDesign, old: boolean) {
    const title = old ? 'Last approval' : 'Current version'
    const selectors = groups.flatMap((g) => (old ? g.before : g.after))
    return (
      <div className="shrink-0" style={{ width: design.width * scale }}>
        <div className="flex h-8 items-center justify-between gap-2 whitespace-nowrap text-label">
          <strong>{title}</strong>
          {old ? (
            <span className="truncate text-ink-soft">
              {previous!.approvedBy} · {new Date(previous!.approvedAt).toLocaleDateString()}
            </span>
          ) : (
            design.width * scale > 290 && <FrameApprovalBadge frame={frame} />
          )}
        </div>
        <div style={{ height: design.height * scale }} className="overflow-hidden bg-white">
          <iframe
            title={title}
            sandbox=""
            tabIndex={-1}
            srcDoc={highlighted(design.html, selectors, old)}
            className="pointer-events-none origin-top-left border-0"
            style={{ width: design.width, height: design.height, transform: `scale(${scale})` }}
          />
        </div>
      </div>
    )
  }
  return (
    <div ref={area} className="min-h-24 flex-1 overflow-auto">
      <div
        className="mx-auto flex min-h-full w-max items-center justify-center"
        style={{ gap, flexDirection: stacked ? 'column' : 'row' }}
      >
        {previous && screen(previous, true)}
        {screen(current, false)}
      </div>
      <BarPill className="absolute bottom-3 right-3 hidden sm:flex">
        <Button
          variant="bare"
          className={barPillIconBtn}
          aria-label="Zoom out"
          disabled={zoom <= 0.25}
          onClick={() => setZoom(zoom / 1.25)}
        >
          <MinusIcon />
        </Button>
        <Button variant="bare" size="sm" onClick={() => setZoom(1)} title="Fit screens">
          {Math.round(scale * 100)}%
        </Button>
        <Button
          variant="bare"
          className={barPillIconBtn}
          aria-label="Zoom in"
          disabled={zoom >= 16}
          onClick={() => setZoom(zoom * 1.25)}
        >
          <PlusIcon />
        </Button>
      </BarPill>
    </div>
  )
}
