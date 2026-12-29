// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ElementComment } from '../shared/types'
import { useFrameComments } from '../src/components/frame/useFrameComments'
import { useStore } from '../src/lib/store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('redraws only frames whose comments change, keeping replies in store order and pins on live roots', () => {
  const root = createRoot(document.createElement('div'))
  const views = new Map<string, ReturnType<typeof useFrameComments>>()
  const selection = { setProbe: vi.fn(), setProbeState: vi.fn(), closeElementPopovers: vi.fn() }
  function Pins({ id }: { id: string }) {
    const threads = useFrameComments({
      frame: { id, width: 100, height: 100 },
      composing: false,
      setComposing: vi.fn(),
      selection,
    })
    views.set(id, threads)
    return null
  }

  const note: ElementComment = { id: 'note', canvasId: 'c', frameId: 'a', from: 'Ada', text: 'Hi', at: 1, snippet: '' }
  const other = { ...note, id: 'other', frameId: 'b', at: 2 }
  const reply = { ...note, id: 'reply', parentId: note.id, at: 3 }
  const { setComments, upsertComment, setOpenCommentThread } = useStore.getState()
  setComments([other, note])
  try {
    act(() => root.render(['a', 'b', 'empty'].map((id) => <Pins key={id} id={id} />)))
    const untouched = views.get('b')
    const empty = views.get('empty')
    act(() => upsertComment(reply))
    expect(views.get('a')?.frameComments).toEqual([reply, note])
    expect(views.get('a')?.comments).toEqual([note])
    expect(views.get('b')).toBe(untouched)
    expect(views.get('empty')).toBe(empty)

    const moved = { ...other, frameId: 'a' }
    act(() => upsertComment(moved))
    expect(views.get('b')?.frameComments).toEqual([])
    expect(views.get('a')?.comments).toEqual([moved, note])
    act(() => setOpenCommentThread(note.id))
    expect(views.get('a')?.openThread).toBe(note.id)
    act(() => upsertComment({ ...note, resolvedAt: 4 }))
    expect(views.get('a')?.openThread).toBeNull()
    expect(views.get('a')?.comments).toEqual([moved])

    // A reconnect replaces the snapshot, including any edits and removals made offline.
    const edited = { ...note, text: 'Updated' }
    act(() => setComments([edited, { ...other, frameId: undefined, pageId: 'p' }]))
    expect(views.get('a')?.frameComments).toEqual([edited])
    expect(views.get('a')?.comments).toEqual([edited])
    expect(views.get('empty')).toBe(empty)
  } finally {
    act(() => root.unmount())
    setComments([])
  }
})
