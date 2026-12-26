import type { Frame } from '../../../shared/types.ts'
import { noteFailedWrite, swallow } from './lifecycle.ts'

/** One frame's saves, as the queue shows them to the writer of its row. */
export interface FrameSaves {
  /** the latest save not yet stored: another one after each save, none once stored or cancelled */
  generation: () => symbol | undefined
  /** the row and its references have been stored for this generation */
  stored: (generation: symbol | undefined) => void
}

/** Writes a frame's row. `mustLand`: the caller needs a row of the frame as it is or newer on disk
 *  when this resolves, so a save made meanwhile is written too rather than left to its own turn. */
export type FrameWriter = (frame: Frame, mustLand: boolean, saves: FrameSaves) => Promise<void>

/** The writer owns SQL and compaction. The queue owns debounce, generation
 * checks and retries. A write finishing late can only clear its own generation. */
export function createFrameQueue(writeFrameRow: FrameWriter) {
  /* Streaming appends update a frame's html on every chunk — debounce per frame
   so the DB sees one row write per burst, not one per keystroke of the reveal. */
  const frameTimers = new Map<string, NodeJS.Timeout>()
  const FRAME_DEBOUNCE_MS = 400

  /* Frames whose latest state is not yet in the database, by write
   generation: marked on every save, cleared only once a write that started
   at the latest generation succeeds. A frame stays dirty through its
   debounce, its write in flight and a failed write, and a dirty frame keeps
   its canvas loaded (store.evictIdle) — dropping it would lose the only
   copy, or reload the stored row over a newer one still being written. */
  const dirtyFrames = new Map<string, symbol>()

  // Keep the row and its reference replacement together. A failed write rejects
  // its own caller but must let the next save of this frame proceed.
  const writesInFlight = new Map<string, { canvasId: string; tail: Promise<void>; cancelled: boolean }>()

  function inFrameOrder(id: string, canvasId: string, write: () => Promise<void>): Promise<void> {
    const prior = writesInFlight.get(id)
    const queue = prior && !prior.cancelled ? prior : { canvasId, tail: Promise.resolve(), cancelled: false }
    const result = prior ? prior.tail.then(() => (queue.cancelled ? undefined : write())) : write()
    const finish = () => {
      if (writesInFlight.get(id)?.tail === settled) writesInFlight.delete(id)
    }
    const settled = result.then(finish, finish)
    queue.tail = settled
    writesInFlight.set(id, queue)
    return result
  }

  function markDirty(frameId: string) {
    dirtyFrames.set(frameId, Symbol())
  }

  /** Write the frame now and resolve once it is on disk, for a caller that
   *  must write something naming the frame's content afterwards. */
  async function saveFrameNow(f: Frame): Promise<void> {
    markDirty(f.id)
    const existing = frameTimers.get(f.id)
    if (existing) clearTimeout(existing)
    frameTimers.delete(f.id)
    // This caller needs its row on disk even if a later save starts before it returns.
    await writeFrame(f, true)
  }

  function queueFrameRow(f: Frame, immediate = false) {
    markDirty(f.id)
    const existing = frameTimers.get(f.id)
    if (existing) clearTimeout(existing)
    if (immediate) {
      frameTimers.delete(f.id)
      swallow(writeFrame(f))
      return
    }
    frameTimers.set(
      f.id,
      setTimeout(() => {
        frameTimers.delete(f.id)
        swallow(writeFrame(f)) // f is mutated in place by the store, so the ref holds the latest state
      }, FRAME_DEBOUNCE_MS),
    )
  }

  async function writeFrame(f: Frame, mustLand = false) {
    try {
      // A queued writer may see a newer generation when its turn arrives.
      // Only that newer save can acknowledge it, even if both read the same HTML.
      const saves = savesOf(f.id, dirtyFrames.get(f.id))
      await inFrameOrder(f.id, f.canvasId, () => writeFrameRow(f, mustLand, saves))
    } catch (error) {
      /* not given up: the frame stays dirty, and the idle sweep writes it again (retryFrameWrite) */
      noteFailedWrite('frames', false)
      throw error
    }
  }

  /** A frame whose latest state is not yet stored: waiting on its debounce,
   *  its write in flight, or its write failed. Its canvas must stay loaded. */
  function frameWritePending(frameId: string): boolean {
    return dirtyFrames.has(frameId)
  }

  /** Write again a dirty frame with nothing scheduled or in flight: one whose
   *  write failed. The idle sweep calls this for the frames that keep their
   *  canvas from being dropped. */
  function retryFrameWrite(f: Frame) {
    if (dirtyFrames.has(f.id) && !frameTimers.has(f.id) && !writesInFlight.has(f.id)) queueFrameRow(f)
  }

  function cancel(frameId: string) {
    const queue = writesInFlight.get(frameId)
    if (queue) queue.cancelled = true
    dirtyFrames.delete(frameId)
    clearTimeout(frameTimers.get(frameId))
    frameTimers.delete(frameId)
  }

  function cancelCanvas(canvasId: string) {
    const pending: Promise<void>[] = []
    for (const [id, queue] of writesInFlight) {
      if (queue.canvasId !== canvasId) continue
      cancel(id)
      pending.push(queue.tail)
    }
    return Promise.all(pending)
  }

  const savesOf = (frameId: string, queued: symbol | undefined): FrameSaves => ({
    generation: () => dirtyFrames.get(frameId),
    stored: (generation) => {
      if (queued === generation && dirtyFrames.get(frameId) === generation) dirtyFrames.delete(frameId)
    },
  })

  function drain(getFrame: (id: string) => Frame | undefined, includeFailed: boolean) {
    const ids = includeFailed ? [...dirtyFrames.keys()] : [...frameTimers.keys()]
    for (const timer of frameTimers.values()) clearTimeout(timer)
    frameTimers.clear()
    return Promise.allSettled(
      ids.map((id) => {
        const frame = getFrame(id)
        return frame ? writeFrame(frame) : Promise.resolve()
      }),
    )
  }

  return {
    inFrameOrder,
    saveFrameNow,
    queueFrameRow,
    writeFrame,
    frameWritePending,
    retryFrameWrite,
    // Reference refreshes and deletes can run without a dirty frame.
    frameWriteBusy: (id: string) => dirtyFrames.has(id) || writesInFlight.has(id),
    cancel,
    cancelCanvas,
    drain,
    dirtyCount: () => dirtyFrames.size,
    scheduled: () => frameTimers.size > 0,
  }
}
