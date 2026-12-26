import { expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import { saveFrameNow } from '../server/db/persist.ts'
import { createFrameImage } from './support/frameImage.ts'
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
it('rolls back the frame when its replacement image link fails', async () => {
  const { frame, rows, refs } = await createFrameImage()
  // Fail the replacement after the frame write has begun.
  await db.execute(sql`ALTER TABLE asset_refs ADD CONSTRAINT reject_replacement CHECK (asset_id <> 'new')`)
  frame.html = '<img src="/a/new.png">'
  frame.updatedAt++
  await expect(saveFrameNow(frame)).rejects.toThrow()
  expect((await rows())[0]?.html).toBe('<img src="/a/old.png">')
  expect((await refs())[0]?.assetId).toBe('old')
})
