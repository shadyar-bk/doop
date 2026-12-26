import { isIdleStream } from '../shared/streamCommands.ts'
import type { Frame } from '../shared/types.ts'
import { memoryStreams } from './actions/playback.ts'
import { chunkComesAgain, commitStreamStep } from './actions/streams.ts'
import type { AppendFrameHtmlCommand, AppendFrameHtmlResult, SettleStreamCommand } from './canvasWrites.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames } from './frameChange/change.ts'
import type { JobOutput } from './frameChange/jobs.ts'
import { isLarge } from './frameChange/size.ts'
import type { StreamStep } from './frameChange/streamFrame.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { store } from './store.ts'

/**
 * Streams into large frames. Each step takes work on the whole document (what the canvas supplies to it, the last
 * chunk's pass over all of it), so a worker takes it (server/frameChange/streamFrame.ts). A step of a small frame is
 * taken here, by the actions themselves (`here`).
 */

type Taken = NonNullable<JobOutput<'streamFrame'>['taken']>
export type InlineChunk = Extract<Taken, { inline: unknown }>['inline']

export function appendWithWorker(
  frame: Frame,
  command: AppendFrameHtmlCommand,
  {
    here,
    refused,
    checkCurrent,
  }: {
    here: () => AppendFrameHtmlResult
    refused: (inline: InlineChunk) => AppendFrameHtmlResult
    checkCurrent: () => void
  },
): AppendFrameHtmlResult | Promise<AppendFrameHtmlResult> {
  const { chunk, actor, start, done, checkEdit } = command
  const canvas = store.getCanvas(frame.canvasId)
  if (!canvas || !isLarge(canvas, frame, [chunk])) {
    if (!checkEdit) return here()
    return checkEdit().then(() => {
      checkCurrent()
      return here()
    })
  }
  const step: StreamStep = {
    kind: 'chunk',
    actor,
    chunk,
    start,
    done,
    streamId: command.streamId,
    refuseUnclosed: actor.kind === 'agent',
  }
  return onWorker<AppendFrameHtmlResult>(frame, step, {
    beforeCommit: checkEdit,
    checkCurrent,
    filed: (written) => ({ ok: true, frame: written }),
    refused,
    gone: () => ({ ok: false, missing: true }),
  }).catch((error: unknown) => {
    chunkComesAgain(frame.id, error, actor, command.streamId)
    throw error
  })
}

/** Whether the stream was still the one found idle, and is settled now. */
export function settleWithWorker(command: SettleStreamCommand, here: () => boolean): boolean | Promise<boolean> {
  const frame = store.getFrame(command.frameId)
  const canvas = frame && store.getCanvas(frame.canvasId)
  const stream = memoryStreams.stream(command.frameId)
  if (!canvas || !isIdleStream(stream, command.lastActivity) || !isLarge(canvas, frame, [])) return here()
  // A retry takes a fresh document, but must never retarget the original expiry.
  const stillIdle = () => memoryStreams.stream(frame.id) === stream && isIdleStream(stream, command.lastActivity)
  return onWorker(
    frame,
    { kind: 'settle', actor: stream.actor },
    {
      filed: () => true,
      refused: here,
      gone: () => stillIdle() && here(),
      stillIdle,
    },
  )
}

interface Answers<Result> {
  stillIdle?: () => boolean
  beforeCommit?: () => Promise<void>
  checkCurrent?: () => void
  filed: (frame: Frame) => Result
  refused: (inline: InlineChunk) => Result
  gone: () => Result
}

function onWorker<Result>(
  frame: Frame,
  step: StreamStep,
  { filed, refused, gone, stillIdle, beforeCommit, checkCurrent }: Answers<Result>,
): Promise<Result> {
  const { id: frameId, canvasId } = frame
  return changeFrames<'streamFrame', Result>({
    canvasId,
    frameId,
    job: 'streamFrame',
    beforeCommit,
    lane: 'agent',
    input: ({ defs, supplies }) => {
      const document = frameSnapshots()(frame)
      return { canvasId, frameId, document, defs, supplies, step, stream: memoryStreams.stream(frameId) }
    },
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit({ taken }) {
      if (!taken) throw new Error('A step of a stream was committed before it was complete')
      if (!taken.ok) return refused(taken.inline)
      if (stillIdle && !stillIdle()) return gone()
      checkCurrent?.()
      const written = commitStreamStep(frameId, step, taken)
      return written ? filed(written) : gone()
    },
    gone,
  })
}
