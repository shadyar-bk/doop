// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Canvas, Frame } from '../shared/types'
import { actWaitFor } from './support/actWaitFor.ts'

type StackWrite = { id: string; z: number }
const restackFrames = vi.fn((_canvasId: string, _frames: StackWrite[]) => Promise.resolve([]))
const createFrame = vi.fn((canvasId: string, input: Partial<Frame> & { name: string }) =>
  Promise.resolve({ ...frameWith('new', 9), canvasId, ...input } as Frame),
)
const deleteFrame = vi.fn((_id: string) => Promise.resolve())
vi.mock('../src/lib/api', () => ({
  api: {
    /* the Components tab's dot asks; nothing waits in these tests */
    canvasLibrary: () => new Promise(() => {}),

    restackFrames: (canvasId: string, frames: StackWrite[]) => restackFrames(canvasId, frames),
    createFrame: (canvasId: string, input: Partial<Frame> & { name: string }) => createFrame(canvasId, input),
    updateFrame: () => Promise.resolve(),
    deleteFrame: (id: string) => deleteFrame(id),
  },
  ApiError: class extends Error {},
  errorMessage: (_err: unknown, fallback: string) => fallback,
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/frameBridge', () => ({
  requestFrame: () => Promise.resolve(null),
  inspectElement: () => Promise.resolve({ rect: { x: 5, y: 5, width: 40, height: 20 } }),
  settleFrames: () => Promise.resolve(),
}))

const { useStore } = await import('../src/lib/store')
const { clearHistory, redo, saveStack, undo } = await import('../src/lib/history')
const { editorSession } = await import('../src/lib/editorSession')
const { settleSaves } = await import('../src/lib/editorMutation')
const { restackFrame, restackFrames: moveGroup } = await import('../src/lib/layerEdits')
const { upsertRoomFrame } = await import('../src/lib/ws')
const { LayersPanel } = await import('../src/components/LayersPanel')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

const page = (body: string) => `<!doctype html>\n<html><head></head><body>${body}</body></html>`

function frameWith(id: string, createdAt: number, html = page('<p>x</p>')): Frame {
  return {
    id,
    canvasId: 'c1',
    name: id,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    html,
    createdAt,
    updatedAt: 0,
    updatedBy: 'me',
  }
}

const shape = page('<div data-doop-drawing="rect" style="position:absolute">x</div>').replace(
  '<body>',
  '<body data-doop-canvas-element="true">',
)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

/* back to front, as the stage paints them */
const stack = () => useStore.getState().canvas?.frames.map((f) => f.id)
/* top to bottom, as the panel lists the top-level rows */
const listed = () =>
  [...container.querySelectorAll<HTMLElement>('[data-row-key]')].map((el) => el.dataset.rowKey!.split('|')[0])

const row = (key: string) => {
  const el = [...container.querySelectorAll<HTMLElement>('[data-row-key]')].find((r) =>
    r.dataset.rowKey!.startsWith(key),
  )
  if (!el) throw new Error(`row ${key} not rendered`)
  return el
}

/* happy-dom has no layout: the row under the pointer is whichever one the
   test names, and every row is 28px tall at y 0 */
function dragRow(from: string, to: string | null, atY = 14) {
  const target = to ? row(to) : container.querySelector<HTMLElement>('[data-slot="panel-body"]')!
  document.elementFromPoint = () => target
  target.getBoundingClientRect = () => ({ top: 0, height: 28 }) as DOMRect
  act(() => {
    row(from).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 0, clientY: 0 }))
  })
  act(() => {
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 10, clientY: atY }))
  })
  act(() => {
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: 10, clientY: atY }))
  })
}

describe('refused layer moves', () => {
  const frames = () => useStore.getState().canvas!.frames
  const back = { ...frameWith('f1', 1), z: 1 }
  const front = { ...frameWith('f2', 2), z: 2 }

  beforeEach(() => {
    clearHistory()
    restackFrames.mockReset()
    useStore.getState().setCanvas({ id: 'c1', name: 'Canvas', frames: [back, front], createdAt: 0, updatedAt: 0 })
    useStore.getState().select('f1')
  })
  afterEach(clearHistory)

  it.each([undefined, 4, 3])('keeps the last saved order (peer position %s) through undo and redo', async (z) => {
    const session = editorSession()
    restackFrames.mockRejectedValueOnce(new Error('refused'))
    restackFrame(frames(), 'f1', 1)
    expect(stack()).toEqual(['f2', 'f1'])
    const peer = z === undefined ? null : { ...back, z, updatedAt: 2, updatedBy: 'Agent', name: 'Edited' }
    if (peer) upsertRoomFrame(peer)
    await settleSaves(session)

    const check = () => {
      expect.soft(frames()).toMatchObject(peer ? [front, peer] : [back, front])
      expect.soft(useStore.getState().selectedIds).toEqual(['f1'])
      expect.soft(restackFrames).toHaveBeenCalledTimes(1)
    }
    check()
    expect.soft(session.history.undo).toHaveLength(0)
    await undo()
    check()
    await redo()
    check()
  })

  it('leaves a previous redo available unless a new move succeeds', async () => {
    restackFrame(frames(), 'f1', 1)
    await undo()
    restackFrames.mockRejectedValueOnce(new Error('offline'))
    restackFrame(frames(), 'f2', 0)
    await redo()
    expect(frames().map((f) => f.z)).toEqual([2, 3])
    expect(restackFrames).toHaveBeenCalledTimes(4)
    await undo()
    restackFrame(frames(), 'f2', 0)
    await redo()
    expect(frames().map((f) => f.z)).toEqual([0, 1])
    expect(restackFrames).toHaveBeenCalledTimes(6)
  })

  it('rolls back only untouched group members, keeping ties, edits and the next valid move', async () => {
    const third = { ...back, id: 'f3' }
    upsertRoomFrame(third)
    upsertRoomFrame({ ...back, id: 'f4' })
    useStore.getState().selectMany(['f1', 'f3'])
    let refuse!: (error: Error) => void
    const pending = new Promise<never>((_, reject) => {
      refuse = reject
    })
    restackFrames.mockReturnValueOnce(pending)
    moveGroup(frames(), ['f1', 'f3'], 2)
    expect(stack()).toEqual(['f4', 'f2', 'f1', 'f3'])
    // Local changes have no new server version. Only f3 changed position.
    useStore.getState().patchFramesLocal({ f3: { z: 7 }, f1: { hidden: true } })
    restackFrame(frames(), 'f2', 3)
    const waiting = undo()
    refuse(new Error('offline'))
    await waiting
    expect(stack()).toEqual(['f1', 'f4', 'f2', 'f3'])
    expect(frames().map((f) => f.z)).toEqual([1, 1, 2, 7])
    expect(frames()[0]?.hidden).toBe(true)
    expect(useStore.getState().selectedIds).toEqual(['f1', 'f3'])
    await undo()
    expect(restackFrames).toHaveBeenCalledTimes(3)
    await redo()
    expect(frames().map((f) => f.z)).toEqual([1, 1, 7, 8])
    expect(restackFrames).toHaveBeenCalledTimes(4)
  })
})

describe('LayersPanel stacking', () => {
  beforeEach(() => {
    restackFrames.mockClear()
    restackFrames.mockImplementation(() => Promise.resolve([]))
    createFrame.mockClear()
    const canvas: Canvas = {
      id: 'c1',
      name: 'Canvas',
      frames: [frameWith('f1', 1), frameWith('f2', 2), { ...frameWith('s1', 3, shape), name: 'Rectangle' }],
    } as Canvas
    useStore.getState().setCanvas(canvas)
    useStore.setState({ selectedId: null, selectedIds: [], selectedElement: null })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root.render(
        <TooltipProvider>
          <LayersPanel onAddFrame={() => {}} />
        </TooltipProvider>,
      ),
    )
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('adds a frame or a canvas shape to the selection with ⌘/Ctrl-click, and drops it again', () => {
    const click = (key: string, init: MouseEventInit = {}) =>
      act(() => {
        row(key).dispatchEvent(new MouseEvent('click', { bubbles: true, ...init }))
      })
    const selected = () => [...useStore.getState().selectedIds].sort()
    click('s1')
    click('f1', { metaKey: true })
    expect(selected()).toEqual(['f1', 's1'])
    expect(row('s1').getAttribute('aria-selected')).toBe('true')
    expect(row('f1').getAttribute('aria-selected')).toBe('true')
    click('f2', { ctrlKey: true })
    expect(selected()).toEqual(['f1', 'f2', 's1'])
    click('f1', { metaKey: true })
    expect(selected()).toEqual(['f2', 's1'])
    /* a plain click narrows to the one row */
    click('f2')
    expect(selected()).toEqual(['f2'])
  })

  it('deletes every selected frame and shape with ⌫ in the tree', () => {
    deleteFrame.mockClear()
    act(() => useStore.getState().selectMany(['f1', 's1']))
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!
    act(() => {
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(deleteFrame.mock.calls.map(([id]) => id).sort()).toEqual(['f1', 's1'])
  })

  it('keeps a shape locked on its own layer when ⌫ deletes the selection', () => {
    deleteFrame.mockClear()
    const lockedShape = shape.replace('data-doop-drawing="rect"', 'data-doop-drawing="rect" data-doop-locked=""')
    act(() => useStore.getState().patchFrameLocal('s1', { html: lockedShape }))
    act(() => useStore.getState().selectMany(['f1', 's1']))
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!
    act(() => {
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(deleteFrame.mock.calls.map(([id]) => id)).toEqual(['f1'])
  })

  it('walks the rows from a canvas shape selected as a whole', () => {
    act(() => useStore.getState().select('s1'))
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!
    act(() => {
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    /* the list runs s1, f2, f1: the row under the shape is f2 */
    expect(useStore.getState().selectedIds).toEqual(['f2'])
  })

  it('lists the frame in front at the top', () => {
    expect(stack()).toEqual(['f1', 'f2', 's1'])
    expect(listed()).toEqual(['s1', 'f2', 'f1'])
  })

  it('brings a frame dragged above the top row to the front', () => {
    dragRow('f1', 's1', 2)
    expect(stack()).toEqual(['f2', 's1', 'f1'])
    expect(listed()).toEqual(['f1', 's1', 'f2'])
    expect(restackFrames).toHaveBeenCalledTimes(1)
    expect(restackFrames.mock.calls[0]?.[1].map((w) => w.id)).toEqual(['f1'])
  })

  it('sends a standalone element dragged under the last row to the back', () => {
    dragRow('s1', 'f1', 26)
    expect(stack()).toEqual(['s1', 'f1', 'f2'])
  })

  it('sends a frame dropped on the list’s empty tail to the back', () => {
    dragRow('f2', null)
    expect(stack()).toEqual(['f2', 'f1', 's1'])
  })

  it('leaves a frame dropped next to itself where it is', () => {
    dragRow('f2', 'f2', 2)
    dragRow('f2', 'f1', 2)
    expect(stack()).toEqual(['f1', 'f2', 's1'])
    expect(restackFrames).not.toHaveBeenCalled()
  })

  it('moves the selected frame with ⌥↑ and ⌥↓, and undoes the move', async () => {
    act(() => useStore.getState().select('f1'))
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!
    const press = (key: string) =>
      act(() => {
        tree.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true }))
      })
    press('ArrowUp')
    expect(stack()).toEqual(['f2', 'f1', 's1'])
    press('ArrowUp')
    expect(stack()).toEqual(['f2', 's1', 'f1'])
    press('ArrowDown')
    expect(stack()).toEqual(['f2', 'f1', 's1'])
    await act(async () => {
      await undo()
    })
    expect(stack()).toEqual(['f2', 's1', 'f1'])
  })

  it('leaves a locked frame or shape where it is', () => {
    act(() => useStore.getState().patchFrameLocal('f1', { locked: true }))
    dragRow('f1', 's1', 2)
    const lockedShape = shape.replace('data-doop-drawing="rect"', 'data-doop-drawing="rect" data-doop-locked=""')
    act(() => useStore.getState().patchFrameLocal('s1', { html: lockedShape }))
    act(() => useStore.getState().select('s1'))
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!
    act(() => {
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
    })
    expect(stack()).toEqual(['f1', 'f2', 's1'])
    expect(restackFrames).not.toHaveBeenCalled()
  })

  it('publishes only the finished order on a move, undo and redo, even for exact ties', async () => {
    act(() => {
      useStore.getState().patchFramesLocal({
        f1: { z: 9, createdAt: 1, hidden: true },
        f2: { z: 9, createdAt: 1 },
        s1: { z: 9, createdAt: 1 },
      })
    })
    const orders: string[][] = []
    const stop = useStore.subscribe(({ canvas }, previous) => {
      if (canvas && canvas.frames !== previous.canvas?.frames) orders.push(canvas.frames.map((f) => f.id))
    })
    onTestFinished(stop)
    dragRow('f1', 's1', 26)
    expect(listed()).toEqual(['s1', 'f1', 'f2'])
    await act(undo)
    expect(listed()).toEqual(['s1', 'f2', 'f1'])
    await act(redo)
    expect(listed()).toEqual(['s1', 'f1', 'f2'])
    expect(orders).toEqual([
      ['f2', 'f1', 's1'],
      ['f1', 'f2', 's1'],
      ['f2', 'f1', 's1'],
    ])
    expect(useStore.getState().canvas?.frames.find((f) => f.id === 'f1')?.hidden).toBe(true)
  })

  it('returns one moved frame to its place among untouched ties', async () => {
    act(() => useStore.getState().patchFrameLocal('f2', { createdAt: 1 }))
    dragRow('f1', 's1', 2)
    expect(stack()).toEqual(['f2', 's1', 'f1'])
    expect(restackFrames.mock.calls[0]?.[1]).toHaveLength(1)
    await act(undo)
    expect(stack()).toEqual(['f1', 'f2', 's1'])
  })

  it('restores exact ties in one update on disconnect, keeping changes made while saving', async () => {
    const before = ['f2', 'f1', 's1'].map((id) => ({ id, z: 9 }))
    const after = before.map(({ id }, z) => ({ id, z }))
    act(() => {
      useStore.getState().patchFramesLocal(Object.fromEntries(before.map(({ id, z }) => [id, { z, createdAt: 1 }])))
    })
    restackFrames.mockRejectedValueOnce(new Error('offline'))
    const changed = vi.fn()
    const stop = useStore.subscribe(changed)
    onTestFinished(stop)
    await act(async () => {
      const saving = saveStack('c1', before, after)
      const moved = stack()
      const updates = changed.mock.calls.length
      useStore.getState().patchFrameLocal('f1', { hidden: true })
      changed.mockClear()
      await expect(saving).rejects.toThrow('offline')
      expect(moved).toEqual(['f2', 'f1', 's1'])
      expect(updates).toBe(1)
      expect(changed).toHaveBeenCalledOnce()
    })
    expect(stack()).toEqual(['f1', 'f2', 's1'])
    expect(useStore.getState().canvas?.frames[0]?.hidden).toBe(true)
  })

  it('ignores a late failure after leaving the editor', async () => {
    restackFrames.mockRejectedValueOnce(new Error('offline'))
    await act(async () => {
      const saving = saveStack('c1', [{ id: 'f1', z: 1 }], [{ id: 'f1', z: 4 }])
      clearHistory()
      await expect(saving).rejects.toThrow('offline')
    })
    expect(stack()).toEqual(['f2', 's1', 'f1'])
  })

  it('puts the whole order back when a renumbering save fails', async () => {
    restackFrames.mockImplementation(() => Promise.reject(new Error('nope')))
    /* f2 and s1 so close that nothing fits between them */
    act(() => {
      useStore.getState().patchFrameLocal('f2', { z: 1_700_000_000_000 })
      useStore.getState().patchFrameLocal('s1', { z: 1_700_000_000_000 + 2 ** -12 })
    })
    dragRow('f1', 's1', 26)
    /* the drop shows at once; the order it goes back to is the one from before it */
    expect(stack()).not.toEqual(['f1', 'f2', 's1'])
    await actWaitFor(() => expect(stack()).toEqual(['f1', 'f2', 's1']))
    expect(restackFrames.mock.calls[0]?.[1]).toHaveLength(3)
  })

  it('renumbers the page before an element dropped into a full gap comes out', async () => {
    /* f1 and f2 so close that nothing fits between them, s1 in front */
    act(() => {
      useStore.getState().patchFrameLocal('f1', { z: 1_700_000_000_000 })
      useStore.getState().patchFrameLocal('f2', { z: 1_700_000_000_000 + 2 ** -12 })
      useStore.getState().patchFrameLocal('s1', { z: 1_700_000_000_001 })
    })
    /* f2's paragraph onto the band above f1's row: between f1 and f2 */
    act(() => row('f2').querySelector<HTMLElement>('[data-icon]')!.click())
    dragRow('f2|body', 'f1', 2)
    /* the element is made once the renumbering is saved */
    await actWaitFor(() => expect(createFrame).toHaveBeenCalledOnce())
    expect(restackFrames).toHaveBeenCalledTimes(1)
    /* the element comes out where the line was: between f1 and f2 */
    expect(stack()).toEqual(['f1', 'new', 'f2', 's1'])
    expect(createFrame.mock.calls[0]?.[1].z).toBe(0.5)
    /* one undo takes the element back in and the renumbering with it, so
       every frame has the `z` it had before the drop */
    await act(async () => {
      await undo()
    })
    expect(stack()).toEqual(['f1', 'f2', 's1'])
    expect(useStore.getState().canvas?.frames.map((f) => [f.id, f.z])).toEqual([
      ['f1', 1_700_000_000_000],
      ['f2', 1_700_000_000_000 + 2 ** -12],
      ['s1', 1_700_000_000_001],
    ])
    expect(restackFrames).toHaveBeenCalledTimes(2)
  })
})
