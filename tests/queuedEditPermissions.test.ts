import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Piscina } from 'piscina'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { canvasRole } from '../server/access.ts'
import { wire } from '../server/actions.ts'
import { db } from '../server/db/index.ts'
import { settleWrites } from '../server/db/persist.ts'
import { frames } from '../server/db/schema.ts'
import { inOrder } from '../server/frameChange/order.ts'
import { WORKER_THRESHOLD } from '../server/frameThread.ts'
import { detached } from '../server/journal.ts'
import { buildMcpServer } from '../server/mcp.ts'
import { store } from '../server/store.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const flush = () => settleWrites((id) => store.getFrame(id))

async function stored(id: string) {
  await flush()
  const [row] = await db.select({ html: frames.html, version: frames.updatedAt }).from(frames).where(eq(frames.id, id))
  expect(row).toBeDefined()
  return row!
}

afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(async () => {
  const { $client } = db as unknown as { $client: { close(): Promise<void> } }
  await $client.close()
})

it.each(['uninterrupted', 'revision load', 'frame queue', 'worker'])(
  'checks edit access before storing a chunk (%s)',
  async (wait) => {
    wire(
      () => {},
      () => {},
    )
    const canvas = store.createCanvas('Shared', 'owner')
    await flush()
    await store.setLinkAccess(canvas.id, 'edit')
    const editor = `editor-${canvas.id}`
    const server = buildMcpServer('Editor', editor)
    const client = new Client({ name: 'editor', version: '1' })
    const [local, remote] = InMemoryTransport.createLinkedPair()
    await server.connect(remote)
    await client.connect(local)
    try {
      const call = (name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: { agent_name: 'Writer', ...args } })
      const created = await call('create_frame', { canvas_id: canvas.id, name: 'A', html: '' })
      expect(created.isError).toBeFalsy()
      const frame = canvas.frames[0]!
      const append = (html_chunk: string, flags: Record<string, boolean>) =>
        call('append_frame_html', { frame_id: frame.id, html_chunk, ...flags })
      const first = await append('<p>First</p>', { start: true })
      expect(first.isError, JSON.stringify(first.content)).toBeFalsy()
      const before = await stored(frame.id)
      expect(before.html).toContain('First')
      const revoke = async () => {
        await detached(() => store.setLinkAccess(canvas.id, 'view'))
        expect(await canvasRole(editor, canvas)).toBe('view')
      }
      if (wait === 'worker') {
        const run = Piscina.prototype.run
        vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async function (this: Piscina, ...args) {
          const reply = await run.apply(this, args)
          await revoke()
          return reply
        })
      } else if (wait !== 'uninterrupted') {
        vi.spyOn(store, 'revisionsGate').mockImplementationOnce(() => {
          if (wait === 'revision load') return revoke()
          void inOrder(frame, revoke)
          return undefined
        })
      }
      const chunk = wait === 'worker' ? 'x'.repeat(WORKER_THRESHOLD) : '<p>Last</p>'
      const result = await append(chunk, { done: true })
      const after = await stored(frame.id)
      if (wait === 'uninterrupted') {
        expect(result.isError).toBeFalsy()
        expect(after.html).toMatch(/First.*Last/s)
        expect(after.version).toBeGreaterThan(before.version)
      } else {
        expect(await canvasRole(editor, canvas)).toBe('view')
        expect.soft(result.isError).toBe(true)
        expect.soft(JSON.stringify(result.content)).toContain('no longer has edit access')
        expect(after).toEqual(before)
      }
    } finally {
      await client.close()
      await server.close()
    }
  },
)
