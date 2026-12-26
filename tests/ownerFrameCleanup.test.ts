import { expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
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
it('removes private frames and image links before account deletion returns', async () => {
  const canvas = store.createCanvas('sample', 'owner')
  const frame = store.createFrame(canvas.id, { name: 'image', html: '<img src="/a/old.png">' }, 'owner')!
  await saveFrameNow(frame)
  const rows = () => db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  const refs = () => db.select().from(t.assetRefs).where(eq(t.assetRefs.frameId, frame.id))
  const { deleteCanvasRowOnlyFor } = await import('../server/db/persist.ts')
  expect(await deleteCanvasRowOnlyFor(frame.canvasId, 'other')).toBeUndefined()
  expect(await rows()).toHaveLength(1)
  expect(await refs()).toHaveLength(1)
  expect(await deleteCanvasRowOnlyFor(frame.canvasId, 'owner')).toEqual({ onActor: false })
  expect(await rows()).toEqual([])
  expect(await refs()).toEqual([])
})
