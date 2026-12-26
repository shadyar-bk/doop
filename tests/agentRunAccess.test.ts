import { expect, it, vi } from 'vitest'
import { isBanned } from '../server/auth.ts'
import { canRunAgentTool } from '../server/agentRunAccess.ts'

const account = vi.hoisted(() => ({ banned: false }))
vi.mock('../server/db/index.ts', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [{ ...account }] }) }) },
}))
vi.mock('../server/access.ts', () => ({ canEditCanvas: async () => true }))
vi.mock('../server/store.ts', () => ({ store: { load: async (id: string) => ({ id }) } }))

it('refreshes a cached account decision before dispatching queued work', async () => {
  expect(await isBanned('queued')).toBe(false)
  account.banned = true
  expect(await isBanned('queued')).toBe(false)
  expect(await canRunAgentTool('queued', 'canvas')).toBe(false)
  account.banned = false
  expect(await canRunAgentTool('queued', 'canvas')).toBe(true)
})
