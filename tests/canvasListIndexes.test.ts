import { beforeAll, describe, expect, it, vi } from 'vitest'
import type express from 'express'
import type { PGlite } from '@electric-sql/pglite'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import {
  canvasIdsOpenToEdit,
  readCanvasesReaching,
  readListedFrames,
  workspaceCanvasIds,
} from '../server/accessReads.ts'

/**
 * The canvas lists find their rows through the `canvases` indexes on owner, workspace and link
 * access, never by reading every canvas: production ran these scans about once a second over the
 * whole table. Each list's own query is planned with sequential scans priced out, and must still
 * look its canvases up by an index condition.
 */

const logged = vi.hoisted(() => [] as { sql: string; params: unknown[] }[])

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  const logger = { logQuery: (sql: string, params: unknown[]) => void logged.push({ sql, params }) }
  return { db: drizzle(await migratedPglite(), { schema, logger }) }
})

const client = () => (db as unknown as { $client: PGlite }).$client

/** The plan of the last query `run` sent that reads `canvases`, with sequential scans priced out. */
async function planOf(run: () => Promise<unknown>): Promise<string> {
  logged.length = 0
  await run()
  const query = logged.filter((q) => /from "canvases"/.test(q.sql)).at(-1)
  if (!query) throw new Error('no query read the canvases table')
  await client().exec('set enable_seqscan = off')
  try {
    const { rows } = await client().query<{ 'QUERY PLAN': string }>(`explain ${query.sql}`, query.params)
    return rows.map((row) => row['QUERY PLAN']).join('\n')
  } finally {
    await client().exec('reset enable_seqscan')
  }
}

const person = (userId: string, workspaceIds: string[] = []) => ({
  userId,
  workspaces: new Map(workspaceIds.map((id) => [id, 'member' as const])),
  folders: new Map(),
  grants: new Map(),
})

beforeAll(async () => {
  await db.insert(t.workspaces).values({ id: 'studio', name: 'Studio', ownerId: 'bo', createdAt: 1, updatedAt: 1 })
  const canvas = (id: string, more: Partial<typeof t.canvases.$inferInsert> = {}) => ({
    id,
    name: id,
    createdAt: 1,
    updatedAt: 1,
    ...more,
  })
  await db
    .insert(t.canvases)
    .values([
      canvas('ann-own', { ownerId: 'ann', updatedAt: 3 }),
      canvas('invited', { ownerId: 'bo', updatedAt: 2 }),
      canvas('in-studio', { ownerId: 'bo', workspaceId: 'studio' }),
      canvas('bo-private', { ownerId: 'bo' }),
      canvas('edit-link', { ownerId: 'bo', linkAccess: 'edit' }),
      canvas('ownerless'),
    ])
  await db.insert(t.canvasMembers).values([
    { canvasId: 'invited', userId: 'ann', addedBy: 'bo', addedAt: 1, role: 'comment' },
    { canvasId: 'invited', userId: 'cam', addedBy: 'bo', addedAt: 2 },
  ])
  /* the planner picks by the table's statistics: a few thousand other people's private canvases
     make it look like production, where a person's canvases are a sliver of the table */
  await client().exec(`
    insert into canvases (id, name, owner_id, created_at, updated_at)
      select 'other-' || n, 'Other', 'person-' || (n % 1000), 1, 1 from generate_series(1, 4000) n;
    analyze canvases`)
}, 30_000)

describe('the canvas lists', () => {
  it("list a person's own, invited and workspace canvases, newest change first", async () => {
    const listed = await readCanvasesReaching(person('ann', ['studio']))
    expect(listed.map((canvas) => canvas.access.id)).toEqual(['ann-own', 'invited', 'in-studio'])
    expect((await readCanvasesReaching(person('ann'))).map((canvas) => canvas.access.id)).toEqual([
      'ann-own',
      'invited',
    ])
  })

  it('read only the viewer’s invite for activity and keep the full list for the dashboard', async () => {
    const invitations = async (scope: 'all' | 'self') => {
      const rows = await readCanvasesReaching(person('ann'), scope)
      return [...rows.find((row) => row.access.id === 'invited')!.access.invites]
    }
    expect(await invitations('self')).toEqual([['ann', 'comment']])
    expect(await invitations('all')).toEqual([
      ['ann', 'comment'],
      ['cam', 'edit'],
    ])
  })

  it('drops revoked activity even when the invitation ends during the feed read and the link is still open', async () => {
    const { accessWrite } = await import('../server/accessReads.ts')
    const persist = await import('../server/db/persist.ts')
    const { mountCanvasRoutes } = await import('../server/routes/canvases.ts')
    await accessWrite(persist.saveMember('edit-link', 'ann', 'bo', 3, 'view'))
    const get = vi.fn()
    mountCanvasRoutes({
      get,
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    } as unknown as express.Express)
    const home = get.mock.calls.find(([path]) => path === '/api/home/activity')!.at(-1)
    const read = vi.spyOn(persist, 'readRecentActivity').mockImplementationOnce(async (ids) => {
      expect(ids).toContain('edit-link')
      await accessWrite(persist.deleteMember('edit-link', 'ann'))
      return ['edit-link', 'invited'].map((canvasId) => ({
        canvasId,
        id: canvasId,
        actorName: 'Bo',
        actorKind: 'user',
        actorColor: '#fff',
        message: 'Edit',
        at: 1,
      }))
    })
    try {
      const json = vi.fn()
      await home({ user: { id: 'ann' } }, { json })
      expect(json).toHaveBeenCalledWith([expect.objectContaining({ canvasId: 'invited' })])
    } finally {
      read.mockRestore()
    }
  })

  it("find a person's canvases by the owner index, invited ones and all", async () => {
    const plan = await planOf(() => readCanvasesReaching(person('ann', ['studio'])))
    expect(plan).toMatch(/Index Cond: \(+owner_id = /)
    expect(plan).toMatch(/Index Cond: \(+workspace_id = /)
    expect(plan).not.toMatch(/Seq Scan on canvases/)
  })

  it('find the canvases an edit link or no owner opens by their indexes', async () => {
    expect((await canvasIdsOpenToEdit()).sort()).toEqual(['edit-link', 'ownerless'])
    const plan = await planOf(canvasIdsOpenToEdit)
    expect(plan).toMatch(/Index Cond: \(+link_access = /)
    expect(plan).toMatch(/Index Cond: \(+owner_id IS NULL/)
  })

  it("find a workspace's canvases by the workspace index", async () => {
    expect(await workspaceCanvasIds('studio')).toEqual(['in-studio'])
    expect(await planOf(() => workspaceCanvasIds('studio'))).toMatch(/Index Cond: \(+workspace_id = /)
  })
})

describe('stored dashboard previews', () => {
  beforeAll(async () => {
    await client().exec(`
      insert into canvases (id, name, owner_id, created_at, updated_at, preview_frame_id, thumbnail_frame_id)
        select id, id, 'previews', 1, 1, id, case when id = 'manual' then id end
        from (values ('wide'), ('tall'), ('skip'), ('manual'), ('current'), ('alone')) as c(id);
      insert into frames (id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by, page_id)
        select id, id, id, 0, 0, case when id = 'current' then 400 else 900 end, 200, '', 1, 1, 'test',
          case when id = 'tall' then 'home' end
        from canvases where owner_id = 'previews';
      insert into frames (id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by, page_id, hidden, demo)
        select id, canvas_id, id, 0, 0, w, h, '', 1, 2, 'test', page, hidden, demo from (values
          ('wide-1', 'wide', 480, 160, null, null, null),
          ('wide-2', 'wide', 480, 160, null, null, null),
          ('tall-1', 'tall', 160, 480, 'home', false, false),
          ('other', 'skip', 400, 400, 'home', null, null),
          ('hidden', 'skip', 400, 400, null, true, null),
          ('demo', 'skip', 400, 400, null, null, true),
          ('short', 'skip', 400, 159.9, null, null, null),
          ('narrow', 'skip', 159.9, 400, null, null, null),
          ('banner', 'skip', 480.1, 160, null, null, null),
          ('strip', 'skip', 160, 480.1, null, null, null),
          ('manual-1', 'manual', 400, 400, null, null, null),
          ('current-1', 'current', 400, 400, null, null, null)
        ) as f(id, canvas_id, w, h, page, hidden, demo)`)
  })

  it('returns just one ID per outdated preview with a suitable frame on the same page', async () => {
    const listed = await readCanvasesReaching(person('previews'))
    const frames = await readListedFrames(listed)
    expect(frames.get('wide')).toEqual({ frameCount: 3, previewFrameId: 'wide', fitPreview: true, reviewPreview: true })
    expect(frames.get('tall')?.reviewPreview).toBe(true)
    expect(frames.get('skip')).toEqual({ frameCount: 8, previewFrameId: 'skip', fitPreview: true })
    const lookup = logged.at(-1)!
    const { rows } = await client().query(lookup.sql, lookup.params)
    expect(rows).toHaveLength(2)
  })

  it('skips the candidate lookup for current, manual and single-frame previews', async () => {
    const listed = await readCanvasesReaching(person('previews'))
    logged.length = 0
    const frames = await readListedFrames(listed.filter((c) => ['current', 'manual', 'alone'].includes(c.access.id)))
    expect(logged).toHaveLength(2) // counts and stored previews
    expect(frames.get('manual')).toEqual({ frameCount: 2, previewFrameId: 'manual', fitPreview: true })
    expect(frames.get('current')).toEqual({ frameCount: 2, previewFrameId: 'current' })
    expect(frames.get('alone')).toEqual({ frameCount: 1, previewFrameId: 'alone', fitPreview: true })
  })
})
