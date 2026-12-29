import { useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { ElementComment, Frame } from '../../../shared/types'
import { useStore, type State } from '../../lib/store'
import { frameCommentHit } from './frameProbe'
import type { useFrameSelection } from './useFrameSelection'

/* where a comment made from the frame's name is pinned: just inside its
   top-left corner, under the name it was made from */
const FRAME_NAME_COMMENT_AT = 12

const empty: ElementComment[] = []
const commentsBySnapshot = new WeakMap<ElementComment[], Map<string, ElementComment[]>>()

/* Group each immutable snapshot once in store order. An upsert keeps the
   other comments' identities, so unchanged frames can keep their list. */
function commentsFor(comments: ElementComment[], frameId: string) {
  let byFrame = commentsBySnapshot.get(comments)
  if (!byFrame) {
    byFrame = new Map<string, ElementComment[]>()
    for (const comment of comments) {
      if (!comment.frameId) continue
      const group = byFrame.get(comment.frameId)
      if (group) group.push(comment)
      else byFrame.set(comment.frameId, [comment])
    }
    commentsBySnapshot.set(comments, byFrame)
  }
  return byFrame.get(frameId) ?? empty
}

interface CommentOptions {
  frame: Pick<Frame, 'id' | 'width' | 'height'>
  composing: boolean
  setComposing: (value: boolean) => void
  selection: Pick<ReturnType<typeof useFrameSelection>, 'setProbe' | 'setProbeState' | 'closeElementPopovers'>
}

export function useFrameComments({ frame, composing, setComposing, selection }: CommentOptions) {
  const { setProbe, setProbeState, closeElementPopovers } = selection
  const frameComments = useStore(useShallow((s: State) => commentsFor(s.comments, frame.id)))
  /* only thread roots get a pin; replies live inside the root's popover */
  const comments = frameComments.filter((c) => !c.parentId && !c.resolvedAt)
  const openThread = useStore((s) =>
    s.openCommentThreadId && comments.some((c) => c.id === s.openCommentThreadId) ? s.openCommentThreadId : null,
  )

  function commentOnFrame() {
    closeElementPopovers()
    /* a frame smaller than the inset keeps the pin on itself, at its middle */
    setProbe(
      frameCommentHit(
        Math.min(FRAME_NAME_COMMENT_AT, frame.width / 2),
        Math.min(FRAME_NAME_COMMENT_AT, frame.height / 2),
      ),
    )
    setComposing(true)
  }

  /* A pin, panel row and email link all open the same thread. */
  const [previous, setPrevious] = useState(openThread)
  if (previous !== openThread) {
    setPrevious(openThread)
    if (openThread) {
      setProbeState(null)
      setComposing(false)
    }
  }

  return { composing, setComposing, openThread, frameComments, comments, commentOnFrame }
}
