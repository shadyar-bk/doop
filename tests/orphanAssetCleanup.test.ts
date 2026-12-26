import { expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { saveFrameNow } from '../server/db/persist.ts'
import { store } from '../server/store.ts'
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
it('keeps orphan rows discoverable when image cleanup fails', async () => {
  const canvas = store.createCanvas('sample', 'owner')
  const frame = store.createFrame(canvas.id, { name: 'image', html: '<img src="/a/old.png">' }, 'owner')!
  await saveFrameNow(frame)
  const rows = () => db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  const refs = () => db.select().from(t.assetRefs).where(eq(t.assetRefs.frameId, frame.id))
  const { alignActorFrameRows } = await import('../server/db/writes/actorFrameRows.ts')
  await db.execute(
    sql`CREATE FUNCTION reject_cleanup() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'failed cleanup'; END $$ LANGUAGE plpgsql`,
  )
  await db.execute(
    sql`CREATE TRIGGER deny_cleanup BEFORE DELETE ON asset_refs FOR EACH ROW EXECUTE FUNCTION reject_cleanup()`,
  )
  const align = () => alignActorFrameRows(frame.canvasId, [], [{ id: frame.id, updatedAt: frame.updatedAt }])
  expect(await align()).toBe(false)
  expect(await rows()).toHaveLength(1)
  expect(await refs()).toHaveLength(1)
  await db.execute(sql`DROP TRIGGER deny_cleanup ON asset_refs`)
  expect(await align()).toBe(true)
  expect(await rows()).toEqual([])
  expect(await refs()).toEqual([])
})
