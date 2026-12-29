import { create } from 'zustand'

/** Includes queued editor drafts and requests in flight, across all controls. */
export const useFrameSaves = create<{ pending: Record<string, number> }>(() => ({ pending: {} }))

/** Resolves once none of the frame's saves is queued or in flight, and what they were answered is on screen. */
export async function whenFrameSaved(frameId: string): Promise<void> {
  while (useFrameSaves.getState().pending[frameId]) {
    await new Promise<void>((resolve) => {
      const stop = useFrameSaves.subscribe(({ pending }) => {
        if (pending[frameId]) return
        stop()
        /* Let the caller apply its reply, then check for saves started in the meantime. */
        setTimeout(resolve)
      })
    })
  }
}

export function beginFrameSave(frameId: string): () => void {
  useFrameSaves.setState(({ pending }) => ({ pending: { ...pending, [frameId]: (pending[frameId] ?? 0) + 1 } }))
  let finished = false
  return () => {
    if (finished) return
    finished = true
    useFrameSaves.setState(({ pending }) => {
      const next = { ...pending }
      if ((next[frameId] ?? 0) > 1) next[frameId] = next[frameId]! - 1
      else delete next[frameId]
      return { pending: next }
    })
  }
}
