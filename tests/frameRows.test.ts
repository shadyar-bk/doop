import type { PGlite, QueryOptions, Results } from '@electric-sql/pglite'
import { describe, expect, it, vi } from 'vitest'
import { inArray } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { setActorCanvas } from '../server/actorCanvasRegistry.ts'
import {
  deleteFrame,
  deleteCanvas,
  dropFrameSaves,
  writeAssetRefs,
  frameWritePending,
  frameWriteBusy,
  readCanvas,
  refreshAssetRefs,
  retryFrameWrite,
  saveFrameNow,
  settleWrites,
} from '../server/db/persist.ts'
import { createFrameQueue } from '../server/db/writes/frameQueue.ts'
import { moveCanvasToPostgres } from '../server/canvasMoves.ts'
import { store } from '../server/store.ts'
import { canvasPages } from '../shared/pages.ts'
import type { Frame, FrameApproval } from '../shared/types.ts'
import { frameRowOf, insertFrameRow } from '../actors/actor-db/rows.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'

/**
 * Every path that writes a frame's row stores its fields the same way (shared/frameFields.ts
 * `frameRowFields`): a frame shown, unlocked and unturned, written as `hidden: false`,
 * `locked: false` and `rotation: 0`, is stored as null in each, and its sign-off is kept
 * wherever the frame carries one. Rows from before that rule, which may hold `false` and a
 * turn of 0, read back as the same frame.
 */

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

/* the way back from an actor reads the canvas's frames and content from it: here, the frame under test
   and no content */
const actorFrames = vi.hoisted(() => [] as unknown[])
vi.mock('../server/actorClient.ts', () => ({
  actors: {
    CanvasActor: {
      get: () => ({
        revokeAccess: async () => {},
        content: async () => ({ components: [], revisions: [], tokens: [], settings: {} }),
        index: async () => ({
          frames: (actorFrames as { id: string; updatedAt: number; html: string }[]).map((frame) => ({
            id: frame.id,
            updatedAt: frame.updatedAt,
            htmlLength: frame.html.length,
          })),
        }),
        frames: async (ids: string[]) => (actorFrames as { id: string }[]).filter((frame) => ids.includes(frame.id)),
      }),
    },
  },
}))

const APPROVAL: FrameApproval = {
  status: 'ready_for_dev',
  approvedBy: 'Reviewer',
  approvedByUserId: 'user-reviewer',
  approvedAt: 2,
  approvedFrameUpdatedAt: 1,
}

/** The fields under test as a person or agent can leave them: off, unturned, signed off. */
const DRIFTING = { hidden: false, locked: false, demo: false, rotation: 0, approval: APPROVAL }

/** The stored columns that the copies used to disagree on, as their rows hold them. */
async function storedColumns(ids: string[]) {
  const rows = await db
    .select({
      id: t.frames.id,
      hidden: t.frames.hidden,
      locked: t.frames.locked,
      demo: t.frames.demo,
      rotation: t.frames.rotation,
      approval: t.frames.approval,
    })
    .from(t.frames)
    .where(inArray(t.frames.id, ids))
  return rows.map(({ id: _id, ...columns }) => columns)
}

/** A frame on a canvas of its own, with the drifting fields set on it in memory. */
function sourceFrame(name: string): Frame {
  const canvas = store.createCanvas(name, 'owner')
  const frame = store.createFrame(canvas.id, { name, html: '<p>hi</p>' }, 'owner')!
  Object.assign(frame, DRIFTING)
  return frame
}

const CANONICAL = { hidden: null, locked: null, demo: null, rotation: null }

it('pins the exact approved document apart from history and keeps the signer across manual review', async () => {
  const { setFrameStatus } = await import('../server/actions.ts')
  const { DEFAULT_FRAME_STATUSES } = await import('../shared/frameStatuses.ts')
  const { approvalSnapshot, listFrameVersions, getFrameVersion, appendFrameVersion } =
    await import('../server/db/persist.ts')
  const canvas = store.createCanvas('Review', 'owner')
  canvas.tokens = [{ name: '--ink', type: 'color', value: '#123456', order: 0, updatedAt: 1, updatedBy: 'Sam' }]
  const frame = store.createFrame(
    canvas.id,
    { name: 'Parts', width: 456, height: 789, html: '<p style="color:var(--ink)">One</p>' },
    'owner',
  )!
  const signer = { id: 'a', name: 'Sam' }
  setFrameStatus(frame.id, DEFAULT_FRAME_STATUSES[2]!, signer)
  const first = { ...frame }
  canvas.tokens[0]!.value = '#abcdef'
  expect(await approvalSnapshot(frame)).toMatchObject({
    approvedBy: 'Sam',
    html: expect.stringContaining('#123456'),
    width: 456,
    height: 789,
  })
  setFrameStatus(frame.id, DEFAULT_FRAME_STATUSES[1]!, { id: 'b', name: 'Lee' })
  expect(frame.approval?.approvedBy).toBe('Lee')
  // A failed replacement write can leave the previous pinned row behind.
  expect(
    await approvalSnapshot({
      ...frame,
      approval: { ...frame.approval!, lastSignOffAt: first.approval!.approvedAt + 1 },
    }),
  ).toBeNull()
  expect(await approvalSnapshot({ ...frame, approval: { ...frame.approval!, lastSignOffAt: undefined } })).toBeNull()
  expect(await approvalSnapshot(frame)).toMatchObject({ approvedBy: 'Sam', approvedAt: first.approval!.approvedAt })
  expect(await listFrameVersions(frame.id)).toEqual([])
  expect(await getFrameVersion(frame.id, 'approval:' + frame.id)).toBeUndefined()
  for (let i = 0; i < 52; i++)
    await appendFrameVersion({
      frameId: frame.id,
      canvasId: canvas.id,
      id: 'history' + i,
      html: String(i),
      width: 1,
      height: 1,
      htmlBytes: 2,
      savedAt: frame.updatedAt + i,
      savedBy: 'Lee',
    })
  expect(await listFrameVersions(frame.id)).toHaveLength(50)
  expect(await approvalSnapshot(frame)).toMatchObject({ html: expect.stringContaining('#123456') })
  store.updateFrame(frame.id, { html: '<p>Two</p>' }, 'Lee')
  setFrameStatus(frame.id, DEFAULT_FRAME_STATUSES[2]!, signer)
  expect(await approvalSnapshot(frame)).toMatchObject({ html: '<p>Two</p>' })
  expect(await approvalSnapshot(first)).toBeNull()
})

describe('frame rows', () => {
  const table: Record<string, unknown>[] = []
  const note = async (path: string, ids: string[]) => {
    const rows = await storedColumns(ids)
    expect(rows.length, path).toBe(ids.length)
    for (const row of rows) table.push({ path, ...row, approval: row.approval?.status ?? null })
    return rows
  }

  it('a live save stores unset fields as null and keeps the sign-off', async () => {
    const frame = sourceFrame('live')
    await saveFrameNow(frame)
    expect(await note('live save (saveFrameNow)', [frame.id])).toEqual([{ ...CANONICAL, approval: APPROVAL }])
  })

  it('a copied canvas stores its frames the same way, its sign-off cleared by the store', async () => {
    const frame = sourceFrame('canvas copy')
    const copy = (await store.duplicateCanvas(frame.canvasId, 'owner', 'owner'))!
    expect(await note('canvas copy (saveCanvasCopy)', [copy.frames[0]!.id])).toEqual([{ ...CANONICAL, approval: null }])
  })

  it('a copied page stores its frames the same way, its sign-off cleared by the store', async () => {
    const frame = sourceFrame('page copy')
    const canvas = store.getCanvas(frame.canvasId)!
    const copy = (await store.duplicatePage(canvas.id, canvasPages(canvas)[0]!.id, 'owner'))!
    expect(
      await note(
        'page copy (savePageCopy)',
        copy.frames.map((f) => f.id),
      ),
    ).toEqual([{ ...CANONICAL, approval: null }])
  })

  it('moving a canvas back from its actor stores its frames the same way, sign-off kept', async () => {
    const frame = { ...sourceFrame('move back'), id: 'moved-back-frame', html: '<p>hi</p>' }
    actorFrames.splice(0, actorFrames.length, frame)
    await moveCanvasToPostgres(frame.canvasId)
    expect(await note('move back (canvasMoves)', [frame.id])).toEqual([{ ...CANONICAL, approval: APPROVAL }])
  })

  it.skipIf(!!sqliteUnavailable)("a canvas actor's own rows store them the same way", () => {
    const sqlite = actorDatabase()
    const frame = { ...sourceFrame('actor'), html: '<p>hi</p>' }
    insertFrameRow(sqlite, { ...frameRowOf(frame), html: frame.html })
    const [row] = sqlite.exec<Record<string, unknown>>(
      'select hidden, locked, demo, rotation, approval from frames where id = ?',
      frame.id,
    )
    expect(row).toEqual({ ...CANONICAL, approval: JSON.stringify(APPROVAL) })
    table.push({ path: 'actor SQLite (frameRowOf / toRow)', ...row, approval: APPROVAL.status })
  })

  it('reads rows from before the rule, false and a turn of 0, as the same frame', async () => {
    const at = { canvasId: 'legacy', name: 'f', x: 0, y: 0, width: 10, height: 10, html: '' }
    const times = { createdAt: 1, updatedAt: 1, updatedBy: 'owner' }
    await db.insert(t.frames).values([
      { ...at, ...times, id: 'legacy-false', hidden: false, locked: false, demo: false, rotation: 0 },
      { ...at, ...times, id: 'legacy-null', hidden: null, locked: null, demo: null, rotation: null },
      { ...at, ...times, id: 'legacy-set', hidden: true, locked: true, rotation: 45, approval: APPROVAL },
    ])
    await db.insert(t.canvases).values({ id: 'legacy', name: 'legacy', createdAt: 1, updatedAt: 1 })
    const { frames } = (await readCanvas('legacy'))!
    const fields = (id: string) => {
      const { hidden, locked, demo, rotation, approval } = frames.find((frame) => frame.id === id)!
      return { hidden, locked, demo, rotation, approval }
    }
    const unset = { hidden: undefined, locked: undefined, demo: undefined, rotation: undefined, approval: undefined }
    expect(fields('legacy-false')).toEqual(unset)
    expect(fields('legacy-null')).toEqual(unset)
    expect(fields('legacy-set')).toEqual({ ...unset, hidden: true, locked: true, rotation: 45, approval: APPROVAL })
    console.table(table)
  })
})

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

function interceptInsert(frame: Frame, table: string, ...beforeInsert: (() => Promise<void>)[]) {
  const client = (db as unknown as { $client: PGlite }).$client
  const query = client.query.bind(client)
  let count = 0
  const spy = vi
    .spyOn(client, 'query')
    .mockImplementation(async <T>(text: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> => {
      if (text.includes(`insert into "${table}"`) && params?.includes(frame.id)) {
        await beforeInsert[count++]?.()
      }
      return query<T>(text, params, options)
    })
  return { spy, query }
}

it.each(['normal', 'frames', 'asset_refs', 'refresh'])(
  'keeps the newest frame and images with delay at %s',
  async (delay) => {
    const frame = sourceFrame('ordered')
    const other = store.createFrame(frame.canvasId, { name: 'other', html: '<img src="/a/other.png">' }, 'owner')!
    await saveFrameNow(frame)
    await saveFrameNow(other)
    const held = gate()
    const release = gate()
    const { spy, query } = interceptInsert(frame, delay === 'refresh' ? 'asset_refs' : delay, () => {
      held.open()
      return release.wait
    })
    try {
      frame.html = '<img src="/a/first.png">'
      frame.updatedAt++
      if (delay === 'refresh') refreshAssetRefs(frame)
      const first = delay === 'refresh' ? held.wait : saveFrameNow(frame)
      if (delay === 'normal') await first
      else await Promise.race([held.wait, first])
      expect(frameWriteBusy(frame.id)).toBe(delay !== 'normal')

      frame.html = '<img src="/a/second.png">'
      frame.updatedAt++
      const second = saveFrameNow(frame)
      // This frame must finish even while the first frame's SQL is held.
      await saveFrameNow(other)
      release.open()
      await Promise.all([first, second])

      const stored = await query(
        'select html, updated_at, asset_id from frames left join asset_refs on frame_id = frames.id where frames.id = $1',
        [frame.id],
      )
      expect(stored.rows).toEqual([{ html: frame.html, updated_at: frame.updatedAt, asset_id: 'second' }])
      expect(frameWriteBusy(frame.id)).toBe(false)
    } finally {
      release.open()
      spy.mockRestore()
    }
  },
)

it('lets a later save proceed after failure and skips cancelled writes waiting their turn', async () => {
  const frame = sourceFrame('retry')
  const release = gate()
  const attempts: string[] = []
  const queue = createFrameQueue(async (f, _mustLand, saves) => {
    attempts.push(f.name)
    if (attempts.length === 1) {
      await release.wait
      throw new Error('write failed')
    }
    saves.stored(saves.generation())
  })
  const first = queue.saveFrameNow(frame)
  const cancelled = queue.saveFrameNow({ ...frame, name: 'cancelled' })
  queue.cancel(frame.id)
  const restored = queue.saveFrameNow({ ...frame, name: 'restored' })
  expect(attempts).toEqual(['retry'])
  release.open()
  await expect(first).rejects.toThrow('write failed')
  await Promise.all([cancelled, restored])
  expect(attempts).toEqual(['retry', 'restored'])
  expect(queue.frameWriteBusy(frame.id)).toBe(false)
})

it.each([false, true])('retries a failed image replacement (actor=%s)', async (actor) => {
  const frame = sourceFrame('retry images')
  frame.html = '<img src="/a/old.png">'
  await saveFrameNow(frame)
  setActorCanvas(frame.canvasId, actor)
  const { spy, query } = interceptInsert(frame, 'asset_refs', async () => {
    throw new Error('image insert failed')
  })
  try {
    frame.html = '<img src="/a/new.png">'
    frame.updatedAt++
    await expect(saveFrameNow(frame)).rejects.toThrow()
    expect(frameWritePending(frame.id)).toBe(true)
    retryFrameWrite(frame)
    await settleWrites((id) => (id === frame.id ? frame : undefined))
    expect((await query('select asset_id from asset_refs where frame_id = $1', [frame.id])).rows).toEqual([
      { asset_id: 'new' },
    ])
    expect(frameWriteBusy(frame.id)).toBe(false)
  } finally {
    setActorCanvas(frame.canvasId, false)
    spy.mockRestore()
  }
})

it.each([
  ['frames', 'frame'],
  ['asset_refs', 'frame'],
  ['frames', 'canvas'],
  ['asset_refs', 'canvas'],
] as const)('holds %s insert through %s deletion', async (table, target) => {
  const frame = sourceFrame('delete')
  await saveFrameNow(frame)
  const held = gate()
  const release = gate()
  const { spy, query } = interceptInsert(frame, table, () => {
    held.open()
    return release.wait
  })
  try {
    frame.html = '<img src="/a/late.png">'
    frame.updatedAt++
    const saving = saveFrameNow(frame)
    await Promise.race([held.wait, saving])
    expect(frameWriteBusy(frame.id)).toBe(true)
    if (target === 'canvas') {
      dropFrameSaves([frame])
      deleteCanvas(frame.canvasId)
    } else deleteFrame(frame.id, frame.canvasId)
    await saveFrameNow(sourceFrame('independent'))
    release.open()
    await saving
    await settleWrites(() => undefined)
    expect((await query('select id from frames where id = $1', [frame.id])).rows).toEqual([])
    expect((await query('select asset_id from asset_refs where frame_id = $1', [frame.id])).rows).toEqual([])
    expect(frameWriteBusy(frame.id)).toBe(false)
  } finally {
    release.open()
    spy.mockRestore()
  }
})

it('keeps the third overlapping save dirty when its image insert fails', async () => {
  const frame = sourceFrame('three saves')
  await saveFrameNow(frame)
  const held = gate()
  const release = gate()
  const { spy, query } = interceptInsert(
    frame,
    'asset_refs',
    () => {
      held.open()
      return release.wait
    },
    async () => {},
    async () => {
      throw new Error('third insert failed')
    },
  )
  const save = (image: string) => {
    frame.html = `<img src="/a/${image}.png">`
    frame.updatedAt++
    return saveFrameNow(frame)
  }
  try {
    const first = save('first')
    await Promise.race([held.wait, first])
    const second = save('second')
    const third = save('third')
    release.open()
    await Promise.all([first, second, expect(third).rejects.toThrow()])
    expect(frameWritePending(frame.id)).toBe(true)
    retryFrameWrite(frame)
    await settleWrites((id) => (id === frame.id ? frame : undefined))
    expect((await query('select asset_id from asset_refs where frame_id = $1', [frame.id])).rows).toEqual([
      { asset_id: 'third' },
    ])
    expect(frameWriteBusy(frame.id)).toBe(false)
  } finally {
    release.open()
    spy.mockRestore()
  }
})

it('ignores actor image repair arriving after deletion', async () => {
  const frame = sourceFrame('late repair')
  setActorCanvas(frame.canvasId, true)
  try {
    await saveFrameNow(frame)
    deleteFrame(frame.id, frame.canvasId)
    await settleWrites(() => undefined)
    await writeAssetRefs(frame, '<img src="/a/deleted.png">')
    expect(
      await db
        .select()
        .from(t.assetRefs)
        .where(inArray(t.assetRefs.frameId, [frame.id])),
    ).toEqual([])
  } finally {
    setActorCanvas(frame.canvasId, false)
  }
})
