import { expect, it } from 'vitest'
import { DEFAULT_FRAME_STATUSES, reopenedRecord, statusRecord } from '../shared/frameStatuses'
import type { Frame } from '../shared/types'
import { filterFrameStatuses, reviewCount } from '../src/lib/frameStatusFilter'

const statuses = [...DEFAULT_FRAME_STATUSES, { ...DEFAULT_FRAME_STATUSES[1]!, id: 'copy', name: 'Copy review' }]
const setter = { user: { id: 'u', name: 'Editor' }, at: 10, frameUpdatedAt: 9 }
const copy = statusRecord(statuses[4]!, statuses, setter)!
const approved = statusRecord(statuses[2]!, statuses, setter)!

function frame(id: string, pageId?: string, approval?: Frame['approval'], x = 0): Frame {
  return {
    id,
    pageId,
    name: id,
    approval,
    x,
    y: 0,
    height: 100,
    width: 100,
    canvasId: 'c',
    createdAt: 0,
    updatedAt: 10,
    updatedBy: 'Editor',
    get html(): string {
      throw Error('Unloaded page')
    },
  }
}

const canvas = {
  id: 'c',
  pages: [
    { id: 'a', name: 'First' },
    { id: 'b', name: 'Second' },
  ],
  frames: [
    frame('right', 'b', copy, 200),
    frame('left', 'b', reopenedRecord(approved)),
    frame('draft'),
    frame('first', 'a', copy),
    frame('signed', 'b', approved),
  ],
}
const ids = (filter: string) => filterFrameStatuses(canvas, statuses, filter).rows.map(({ frame }) => frame.id)

it('orders matches by page then reading order without reading HTML', () => {
  expect(ids('category:review')).toEqual(['first', 'left', 'right'])
  expect(ids('status:review')).toEqual(['left'])
  expect(ids('status:copy')).toEqual(['first', 'right'])
  expect(ids('changed')).toEqual(['left'])
  expect(ids('category:done')).toEqual([])
  expect(filterFrameStatuses(canvas, statuses, 'status:draft').rows[0]?.page.id).toBe('a')
})

it('counts the whole canvas independently of the filter, counting a reopened approval once', () => {
  const { counts } = filterFrameStatuses(canvas, statuses, 'category:draft')
  expect(reviewCount(canvas.frames)).toBe(3)
  expect(Object.fromEntries(counts)).toEqual({
    all: 5,
    changed: 1,
    'category:review': 3,
    'category:draft': 1,
    'category:approved': 1,
    'status:review': 1,
    'status:copy': 2,
    'status:draft': 1,
    'status:approved': 1,
  })
})

it('resolves retired statuses and legacy approvals through the same rules as badges', () => {
  const legacy = frame('old', undefined, {
    ...approved,
    status: 'needs_review',
    category: undefined,
    statusId: undefined,
  })
  const frames = [legacy, frame('removed', undefined, copy)]
  const result = filterFrameStatuses({ id: 'c', frames }, DEFAULT_FRAME_STATUSES, 'status:review')
  expect(result.rows.map(({ page }) => page.name)).toEqual(['Page 1', 'Page 1'])
  expect(result.counts.get('changed')).toBe(1)
  expect(reviewCount(frames)).toBe(2)
})
