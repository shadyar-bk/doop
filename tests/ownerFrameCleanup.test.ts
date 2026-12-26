import { expect, it, vi } from 'vitest'
import { createFrameImage } from './support/frameImage.ts'
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
it('removes private frames and image links before account deletion returns', async () => {
  const { frame, rows, refs } = await createFrameImage()
  const { deleteCanvasRowOnlyFor } = await import('../server/db/persist.ts')
  expect(await deleteCanvasRowOnlyFor(frame.canvasId, 'other')).toBeUndefined()
  expect(await rows()).toHaveLength(1)
  expect(await refs()).toHaveLength(1)
  expect(await deleteCanvasRowOnlyFor(frame.canvasId, 'owner')).toEqual({ onActor: false })
  expect(await rows()).toEqual([])
  expect(await refs()).toEqual([])
})
