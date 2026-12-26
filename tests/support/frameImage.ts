import { eq } from 'drizzle-orm'
import { db } from '../../server/db/index.ts'
import * as t from '../../server/db/schema.ts'
import { saveFrameNow } from '../../server/db/persist.ts'
import { store } from '../../server/store.ts'

export async function createFrameImage() {
  const canvas = store.createCanvas('sample', 'owner')
  const frame = store.createFrame(canvas.id, { name: 'image', html: '<img src="/a/old.png">' }, 'owner')!
  await saveFrameNow(frame)
  const rows = () => db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  const refs = () => db.select().from(t.assetRefs).where(eq(t.assetRefs.frameId, frame.id))
  return { frame, rows, refs }
}
