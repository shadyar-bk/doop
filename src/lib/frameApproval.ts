import type { Frame } from '../../shared/types'
import {
  DEFAULT_FRAME_STATUSES,
  isApproved,
  approvalCategory,
  isSignOff,
  type FrameStatus,
} from '../../shared/frameStatuses'
import { api, errorMessage } from './api'
import { beginMutation } from './editorMutation'
import { createContext, useCallback, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { pageFrames } from '../../shared/pages'
import { composeFrame } from './frameCompose'
import { frameHtmlReady } from './pages'
import { canApproveOpenCanvas, useStore } from './store'
import { useFrameSaves } from './frameSaves'

export const OpenReview = createContext<((id: string) => void) | null>(null)

export function useReviewQueue(canvasId: string) {
  const [review, setReview] = useState<{ id: string; signed: boolean } | null>(null)
  const openReview = useCallback((id: string) => {
    const frame = useStore.getState().canvas?.frames.find((f) => f.id === id)
    if (frame) setReview({ id, signed: isApproved(frame.approval) })
  }, [])
  const queue = useStore(
    useShallow((s) => {
      if (!s.canvas || s.canvas.id !== canvasId) return []
      const frames = s.activePageId ? pageFrames(s.canvas, s.activePageId) : s.canvas.frames
      return frames.filter((f) => approvalCategory(f.approval) === 'review').map((f) => f.id)
    }),
  )
  const signed = useStore(
    (s) =>
      review?.signed &&
      s.canvas?.id === canvasId &&
      isApproved(s.canvas.frames.find((f) => f.id === review.id)?.approval),
  )
  const visible = review && (signed || queue.includes(review.id))
  const deleted = useStore(
    (s) => !!review && s.canvas?.id === canvasId && !s.canvas.frames.some((f) => f.id === review.id),
  )
  if (review && !visible) {
    // Stay in the queue only on deletion. Signing off still ends the visit.
    setReview(deleted && !review.signed && queue.length ? { id: queue[0]!, signed: false } : null)
  }
  return {
    queue,
    openReview,
    session: visible
      ? {
          id: review.id,
          queue: signed ? [review.id] : queue,
          onSelect: openReview,
          // A late approval must not dismiss another visit, even to the same frame.
          onClose: () => setReview((current) => (current === review ? null : current)),
        }
      : null,
  }
}

/** The open canvas's frame statuses: its workspace's, or the defaults. */
export function useFrameStatuses(): readonly FrameStatus[] {
  return useStore((s) => s.canvas?.frameStatuses) ?? DEFAULT_FRAME_STATUSES
}

/** Move frames to a status. Waits for server confirmation: a sign-off must
 *  never appear to succeed offline, and a frame with changes still saving or
 *  streaming is never signed off. */
export function setFramesStatus(
  frames: Frame[],
  status: FrameStatus,
  review?: { html: string; revision: string },
): Promise<boolean> {
  const mutation = beginMutation(frames[0]?.canvasId)
  return mutation.track(saveBatch())

  async function saveBatch() {
    let saved = 0
    let failure: string | undefined
    for (const frame of frames) {
      const state = useStore.getState()
      if (!mutation.current() || !canApproveOpenCanvas(state)) return false
      if (review) {
        const live = state.canvas?.frames.find((f) => f.id === frame.id)
        if (
          !live ||
          !frameHtmlReady(state, frame.id) ||
          live.updatedAt !== frame.updatedAt ||
          live.width !== frame.width ||
          live.height !== frame.height ||
          composeFrame(live.html) !== review.html
        )
          return false
      }
      if (
        isSignOff(status.category) &&
        (useFrameSaves.getState().pending[frame.id] || useStore.getState().streams[frame.id])
      ) {
        failure = 'Wait for changes to finish saving before approving.'
        continue
      }
      try {
        const updated = review
          ? await api.setFrameStatus(frame.id, status.id, frame.updatedAt, review.revision)
          : await api.setFrameStatus(frame.id, status.id, frame.updatedAt)
        if (!mutation.current()) return false
        const current = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
        // A newer websocket update may arrive before this response. Keep it.
        if (current && current.updatedAt <= updated.updatedAt) {
          useStore.getState().patchFrameLocal(frame.id, {
            approval: updated.approval,
            updatedAt: updated.updatedAt,
            updatedBy: updated.updatedBy,
          })
        }
        if (
          review &&
          (!current ||
            current.updatedAt > updated.updatedAt ||
            approvalCategory(updated.approval) !== 'approved' ||
            updated.approval?.approvedFrameUpdatedAt !== frame.updatedAt)
        )
          return false
        saved++
      } catch (err) {
        failure = errorMessage(err, 'Couldn’t update the status. Please try again.')
      }
    }
    if (failure && mutation.current() && !review) {
      const prefix = saved ? `${saved} of ${frames.length} screens updated. ` : ''
      useStore.getState().pushNotice(prefix + failure)
    }
    return saved === frames.length
  }
}
