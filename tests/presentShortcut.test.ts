// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types'

const { isPresentShortcut } = await import('../src/lib/keys')
const { canPresentFrame, presentStartFrame } = await import('../src/lib/present')

const chord = (over: Partial<Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>>) => ({
  key: 'Enter',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
})

function frame(id: string, y: number, over: Partial<Frame> = {}): Frame {
  return { id, name: id, x: 0, y, width: 100, height: 100, html: '', pageId: 'p1', ...over } as Frame
}

describe('Play availability', () => {
  it('agrees with activation for selections, legacy pages and stale starts', () => {
    const visible = frame('a', 20)
    const hidden = frame('b', 0, { hidden: true })
    const moved = frame('a', 10, { pageId: 'p2' })
    const legacy = frame('old', 0, { pageId: undefined })
    for (const frames of [[], [visible], [hidden], [moved], [legacy], [hidden, visible], [moved, hidden]]) {
      for (const startFrameId of [undefined, 'a', 'b', 'deleted']) {
        const pages = [
          { id: 'p1', name: 'One', startFrameId },
          { id: 'p2', name: 'Two' },
        ]
        const canvas = { id: 'c', pages, frames } as Canvas
        for (const value of [null, canvas, { ...canvas, pages: undefined }]) {
          for (const selected of [null, 'selected']) {
            for (const page of [null, 'p1', 'p2', 'c:page1']) {
              expect(canPresentFrame(value, selected, page)).toBe(!!presentStartFrame(value, selected, page))
            }
          }
        }
      }
    }
  })

  it('stops at the first visible frame without comparing positions', () => {
    const first = frame('a', 0)
    const later = frame('b', 0)
    const unexpected = () => {
      throw Error('availability resolved the start')
    }
    Object.defineProperties(first, { x: { get: unexpected }, y: { get: unexpected } })
    Object.defineProperty(later, 'pageId', { get: unexpected })
    const canvas = { id: 'c', frames: [first, later] } as Canvas
    expect(canPresentFrame(canvas, null, 'p1')).toBe(true)
  })
})

describe('⌘⌥↩ present from frame', () => {
  it('matches ⌘⌥↩ on Mac and Ctrl+Alt+Enter elsewhere', () => {
    expect(isPresentShortcut(chord({ metaKey: true, altKey: true }))).toBe(true)
    expect(isPresentShortcut(chord({ ctrlKey: true, altKey: true }))).toBe(true)
    /* Enter alone, ⌘↩ and ⌥↩ mean other things; Shift is not part of the chord */
    expect(isPresentShortcut(chord({}))).toBe(false)
    expect(isPresentShortcut(chord({ metaKey: true }))).toBe(false)
    expect(isPresentShortcut(chord({ altKey: true }))).toBe(false)
    expect(isPresentShortcut(chord({ metaKey: true, altKey: true, shiftKey: true }))).toBe(false)
    expect(isPresentShortcut(chord({ key: 'Return', metaKey: true, altKey: true }))).toBe(false)
  })

  it('presents the selected frame, else the page flow start, else nothing', () => {
    const canvas = {
      id: 'c1',
      name: 'Canvas',
      pages: [{ id: 'p1', name: 'Page', startFrameId: 'b' }],
      frames: [frame('a', 0), frame('b', 50)],
    } as unknown as Canvas
    expect(presentStartFrame(canvas, 'a', 'p1')).toBe('a')
    expect(presentStartFrame(canvas, null, 'p1')).toBe('b')
    expect(presentStartFrame(null, null, 'p1')).toBe(null)
    expect(presentStartFrame({ ...canvas, frames: [] }, null, 'p1')).toBe(null)
  })
})
