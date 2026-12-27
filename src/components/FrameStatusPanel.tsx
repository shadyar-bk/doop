import { type ComponentProps, memo, useContext, useMemo, useRef, useState } from 'react'
import { FRAME_STATUS_CATEGORIES, frameStatusOf, isSignOff, type FrameStatus } from '../../shared/frameStatuses'
import type { Frame } from '../../shared/types'
import { useChecklist } from '../hooks/use-checklist'
import { OpenReview, setFramesStatus, useFrameStatuses } from '../lib/frameApproval'
import { useFrameSaves } from '../lib/frameSaves'
import { filterFrameStatuses, reviewCount } from '../lib/frameStatusFilter'
import { useT } from '../lib/i18n'
import { timeAgo } from '../lib/time'
import { openFrame } from '../lib/pages'
import { canApproveOpenCanvas, useStore } from '../lib/store'
import { cn } from '../lib/utils'
import { CATEGORY_LABEL, FrameApprovalBadge, StatusDot, statusLine } from './FrameApproval'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { IconButton } from './ui/icon-button'
import { ChevronLeftIcon, ChevronRightIcon, ListChecksIcon, PageIcon, SlidersIcon } from './ui/icons'
import { PanelBody, PanelCount, PanelIconTab } from './ui/panel'
import { ToolbarControl } from './ui/toolbar'
import { Pressable } from './ui/pressable'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from './ui/select'

const NO_FRAMES: Frame[] = []
const PAGE_SIZE = 40
const REVIEW = 'category:review'

/* Count once per immutable frame list. A pan should not scan every frame,
   and a drag that leaves the total unchanged should not redraw the badge. */
const reviewCounts = new WeakMap<Frame[], number>()

function useReviewCount() {
  return useStore((s) => {
    const frames = s.canvas?.frames ?? NO_FRAMES
    const cached = reviewCounts.get(frames)
    if (cached !== undefined) return cached
    const count = reviewCount(frames)
    reviewCounts.set(frames, count)
    return count
  })
}

export function ReviewTab() {
  const t = useT()
  const count = useReviewCount()
  const label = t('panels.statusOpen', { count })
  return (
    <PanelIconTab
      value="review"
      icon={<ListChecksIcon />}
      title={label}
      aria-label={label}
      badge={<PanelCount count={count} />}
    >
      {t('stage.statusCategoryReview')}
    </PanelIconTab>
  )
}

export function ReviewShortcut(props: Pick<ComponentProps<typeof ToolbarControl>, 'side' | 'onClick'>) {
  const t = useT()
  const count = useReviewCount()
  return (
    <ToolbarControl {...props} label={t('panels.statusOpen', { count })}>
      <ListChecksIcon />
      <PanelCount count={count} />
    </ToolbarControl>
  )
}

/** A result is a link to the frame. Its checkbox is independent of the
 *  canvas selection, which belongs to just one page. */
const FrameResult = memo(function FrameResult({
  frame,
  page,
  status,
  onNavigate,
}: {
  frame: Frame
  page: string
  status: FrameStatus
  onNavigate?: () => void
}) {
  const t = useT()
  const review = useContext(OpenReview)
  const onPage = useStore((s) => !s.activePageId || (frame.pageId ?? s.canvas?.pages?.[0]?.id) === s.activePageId)
  const current = useStore((s) => s.selectedId === frame.id)
  const line = statusLine(t, frame)
  return (
    <>
      <Pressable
        className={cn(
          'min-w-0 flex-1 rounded-control px-2 py-2 text-left text-label/4.5 text-ink hover:bg-sub',
          current && 'bg-paper-deep',
        )}
        aria-current={current || undefined}
        onClick={() => {
          openFrame(frame.id)
          onNavigate?.()
        }}
      >
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="truncate font-medium" title={frame.name}>
            {frame.name}
          </span>
          <span className="flex max-w-[45%] shrink-0 items-center gap-1 text-caption text-ink-faint" title={page}>
            <PageIcon className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{page}</span>
          </span>
        </span>
        <span className="mt-1 flex min-w-0 items-center gap-2">
          {frame.approval ? (
            <OpenReview.Provider value={null}>
              <FrameApprovalBadge frame={frame} />
            </OpenReview.Provider>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 text-caption text-ink-soft">
              <StatusDot status={status} />
              <span className="truncate">{status.name}</span>
            </span>
          )}
        </span>
        {frame.approval && (
          <span className="mt-0.5 block truncate text-caption text-ink-faint" title={line}>
            <span className="sr-only">{line}</span>
            <span aria-hidden>
              {frame.approval.approvedBy} · {timeAgo(frame.approval.approvedAt)}
            </span>
          </span>
        )}
      </Pressable>
      {review && onPage && (status.category === 'review' || isSignOff(status.category)) && (
        <Button
          size="sm"
          variant="bare"
          className="my-auto"
          aria-label={'Compare ' + frame.name}
          onClick={() => review(frame.id)}
        >
          Compare
        </Button>
      )}
    </>
  )
})

/* Check the revision reviewed. An intervening edit must not silently
   approve a newer version, even when the filter still matches. */
function revision(frame: Frame) {
  return frame.id + ':' + frame.updatedAt
}

export function FrameStatusPanel({
  canvasId,
  onClose,
  onNavigate,
}: {
  canvasId: string
  onClose: () => void
  onNavigate?: () => void
}) {
  const t = useT()
  const statuses = useFrameStatuses()
  const frames = useStore((s) => (s.canvas?.id === canvasId ? s.canvas.frames : NO_FRAMES))
  const pages = useStore((s) => s.canvas?.pages)
  const approver = useStore(canApproveOpenCanvas)
  const [filter, setFilter] = useState(REVIEW)
  const [offset, setOffset] = useState(0)
  const [saving, setSaving] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const { counts, rows } = useMemo(
    () => filterFrameStatuses({ id: canvasId, frames, pages }, statuses, filter),
    [canvasId, frames, pages, statuses, filter],
  )
  const start = Math.min(offset, Math.max(0, Math.floor((rows.length - 1) / PAGE_SIZE) * PAGE_SIZE))
  const visible = rows.slice(start, start + PAGE_SIZE)
  const { selected, set, checkbox } = useChecklist(rows.map(({ frame }) => revision(frame)))
  const picked = approver ? rows.filter(({ frame }) => selected.has(revision(frame))).map(({ frame }) => frame) : []
  const streaming = useStore((s) => picked.some((frame) => s.streams[frame.id]))
  const pending = useFrameSaves((s) => picked.some((frame) => s.pending[frame.id]))
  const waiting = counts.get(REVIEW) ?? 0

  function changeFilter(value: string) {
    setFilter(value)
    setOffset(0)
    set([])
  }
  if (filter.startsWith('status:') && !statuses.some((s) => 'status:' + s.id === filter)) {
    changeFilter(REVIEW)
  } else {
    if (offset !== start) setOffset(start)
    if (picked.length !== selected.size) set(picked.map(revision))
  }

  async function apply(id: string) {
    const status = statuses.find((s) => s.id === id)
    if (!status || !approver || saving || !picked.length) return
    setSaving(true)
    try {
      await setFramesStatus(picked, status)
      set([])
    } finally {
      setSaving(false)
    }
  }

  function option(value: string, label: string, status?: FrameStatus) {
    return (
      <SelectItem key={value} value={value} className="*:min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          {status && <StatusDot status={status} />}
          <span className="truncate">{label}</span>
          <span className="text-ink-soft tabular-nums">{counts.get(value) ?? 0}</span>
        </span>
      </SelectItem>
    )
  }

  return (
    <section
      className="flex min-h-0 flex-1 flex-col"
      aria-label={t('workspace.statusesTitle')}
      onKeyDown={(event) => {
        /* Keep canvas shortcuts off the checklist and its portalled menus. */
        event.stopPropagation()
        if (event.key === 'Escape' && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <div className="flex flex-col gap-1 px-3 pt-2 pb-1">
        <span role="status" className="sr-only">
          {t('panels.statusWaiting', { count: waiting })}
        </span>
        <Select value={filter} onValueChange={changeFilter}>
          <SelectTrigger
            ref={trigger}
            size="field"
            className="max-w-full self-start gap-1.5 bg-paper-deep text-label font-medium hover:bg-sub"
            aria-label={t('panels.statusFilter')}
          >
            <SlidersIcon className="shrink-0" aria-hidden />
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" className="max-w-[min(340px,90vw)]">
            {option('all', t('panels.statusAll'))}
            {option('changed', t('stage.changedSinceApproval'))}
            <SelectSeparator />
            <SelectGroup aria-label={t('panels.statusCategories')}>
              <div className="px-2 py-1 text-caption text-ink-soft">{t('panels.statusCategories')}</div>
              {FRAME_STATUS_CATEGORIES.map((category) => option('category:' + category, t(CATEGORY_LABEL[category])))}
            </SelectGroup>
            <SelectSeparator />
            <SelectGroup aria-label={t('stage.status')}>
              <div className="px-2 py-1 text-caption text-ink-soft">{t('stage.status')}</div>
              {statuses.map((status) => option('status:' + status.id, status.name, status))}
            </SelectGroup>
          </SelectContent>
        </Select>
        {!approver && <p className="text-caption text-ink-soft">{t('stage.approvalApproversOnly')}</p>}
      </div>
      <PanelBody key={filter + ':' + start} className="px-2 py-1">
        {rows.length === 0 && (
          <p role="status" className="px-4 py-6 text-center text-label text-ink-faint">
            {t('panels.statusEmpty')}
          </p>
        )}
        <ul>
          {visible.map(({ page, frame }) => (
            <li key={frame.id} className="flex items-start rounded-control has-checked:bg-sub hover:bg-sub">
              {approver && (
                <label className="relative cursor-pointer px-1.5 py-2.5">
                  <Checkbox
                    boxClassName="size-4"
                    aria-label={t('panels.statusSelect', { frame: frame.name, page: page.name })}
                    disabled={saving}
                    {...checkbox(revision(frame))}
                  />
                </label>
              )}
              <FrameResult
                frame={frame}
                page={page.name}
                status={frameStatusOf(frame.approval, statuses)}
                onNavigate={onNavigate}
              />
            </li>
          ))}
        </ul>
      </PanelBody>
      {rows.length > PAGE_SIZE && (
        <div className="flex items-center justify-between border-t border-line-soft px-3 py-2 text-caption text-ink-soft">
          <IconButton
            size="sm"
            aria-label={t('actions.previousPage')}
            disabled={!start}
            onClick={() => setOffset(start - PAGE_SIZE)}
          >
            <ChevronLeftIcon size="rail" />
          </IconButton>
          <span role="status">
            {start + 1}–{start + visible.length} / {rows.length}
          </span>
          <IconButton
            size="sm"
            aria-label={t('actions.nextPage')}
            disabled={start + PAGE_SIZE >= rows.length}
            onClick={() => setOffset(start + PAGE_SIZE)}
          >
            <ChevronRightIcon size="rail" />
          </IconButton>
        </div>
      )}
      {approver && (picked.length > 0 || saving) && (
        <div className="flex flex-col gap-2 border-t border-line-soft p-3">
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Select value="" disabled={saving} onValueChange={(id) => void apply(id)}>
              <SelectTrigger
                className="min-w-fit flex-1"
                size="sm"
                aria-label={picked.length > 1 ? t('stage.setStatusOf', { count: picked.length }) : t('stage.setStatus')}
              >
                <span className="whitespace-nowrap text-ink">
                  {saving ? t('stage.saving') : `${t('stage.setStatus')} (${picked.length})`}
                </span>
              </SelectTrigger>
              <SelectContent
                align="start"
                className="max-w-[min(340px,90vw)] wrap-anywhere"
                onCloseAutoFocus={(e) => {
                  if (!saving && picked.length) return
                  e.preventDefault()
                  trigger.current?.focus()
                }}
              >
                {statuses.map((status) => (
                  <SelectItem
                    key={status.id}
                    value={status.id}
                    disabled={
                      picked.every((frame) => frameStatusOf(frame.approval, statuses).id === status.id) ||
                      (isSignOff(status.category) && (pending || streaming))
                    }
                  >
                    <span className="flex items-center gap-1.5">
                      <StatusDot status={status} />
                      {status.name}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="bare"
              size="inline"
              disabled={saving}
              onClick={() => {
                set([])
                trigger.current?.focus()
              }}
            >
              {t('canvas.clear')}
            </Button>
          </div>
          {(pending || streaming) && <span className="text-caption text-ink-soft">{t('stage.approvalWait')}</span>}
        </div>
      )}
    </section>
  )
}
