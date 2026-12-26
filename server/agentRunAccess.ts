import { canEditCanvas } from './access.ts'
import { generation } from './accessGeneration.ts'
import { isBanned } from './auth.ts'
import { store } from './store.ts'

/** Read membership after the ban lookup. An access write during the read
 * invalidates its result even if the old role was already in flight. */
export async function canRunAgentTool(userId: string, canvasId: string) {
  const canvas = await store.load(canvasId)
  if (!canvas || (await isBanned(userId, { fresh: true }))) return false
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = generation
    const allowed = await canEditCanvas(userId, canvas)
    if (before === generation) return allowed
  }
  return false
}
