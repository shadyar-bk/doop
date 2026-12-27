import type { ElementComment } from '../shared/types.ts'
import { createFrame } from '../server/actions/frames.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Piscina } from 'piscina'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, expect, it, vi } from 'vitest'

import { wire } from '../server/actions.ts'
import { db } from '../server/db/index.ts'
import { settleWrites } from '../server/db/persist.ts'
import { frames } from '../server/db/schema.ts'
import { inOrder } from '../server/frameChange/order.ts'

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

import { register, assign, accept, renew, changeInbox } from '../server/commentInbox.ts'
import { setComments } from '../server/actions/commentLog.ts'
import { runCanvasWrite } from '../server/canvasWrites.ts'
import { randomUUID } from 'node:crypto'
it.each([
  'control',
  'heartbeat',
  'expired',
  'worker-close-register',
  'reassign',
  'close',
  'revoke',
  'close-register',
  'human',
  'worker-revoke',
  'worker-retire',
])('waiting %s', async (mode) => {
  wire(
    () => {},
    () => {},
  )
  const canvas = store.createCanvas('Audit', 'owner')
  await flush()
  await store.setLinkAccess(canvas.id, 'edit')
  const editor = 'agent-' + canvas.id
  const server = buildMcpServer('Editor', editor)
  const client = new Client({ name: 'editor', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  try {
    const large = mode.startsWith('worker')
    const html = '<p data-doop-id="abc123">Initial</p>' + (large ? '<div>' + 'x'.repeat(190000) + '</div>' : '')
    createFrame(canvas.id, { name: 'A', html }, { name: 'Test', kind: 'user', color: 'red' })
    const frame = canvas.frames[0]!
    const before = await stored(frame.id)
    const handle = randomUUID()
    const details = { kind: 'Codex', label: 'A', frame: frame.id, element: 'abc123' } as const
    const r = register(editor, canvas.id, handle, details)!
    const c: ElementComment = {
      id: randomUUID(),
      canvasId: canvas.id,
      frameId: frame.id,
      elementId: 'abc123',
      text: '@Codex change',
      authorKind: 'user',
      fromUserId: editor,
      at: 1,
      snippet: '',
      from: 'A',
    }
    setComments(canvas.id, [c])
    assign(c, { id: r.id, ...details })
    const generation = c.inbox!.generation,
      receipt = randomUUID()
    expect(accept(c, r, generation, receipt)).toBe(true)
    let hit = false
    const interrupt = async () => {
      hit = true
      if (mode.includes('revoke')) await detached(() => store.setLinkAccess(canvas.id, 'view'))
      if (mode.includes('retire') || mode === 'reassign') changeInbox(c)
      if (mode === 'heartbeat') register(editor, canvas.id, handle, details)
      if (mode === 'expired') register(editor, canvas.id, handle, details, r.until + 1)
      if (mode.includes('close')) renew(r.id, true)
      if (mode.includes('close-register')) register(editor, canvas.id, handle, details)
      if (mode === 'human') frame.updatedAt++
    }
    if (large) {
      const run = Piscina.prototype.run
      vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async function (this: Piscina, ...args) {
        const out = await run.apply(this, args)
        await interrupt()
        return out
      })
    }
    let release: () => void
    const ahead = large ? undefined : inOrder(frame, () => new Promise<void>((resolve) => (release = resolve)))
    const result = runCanvasWrite(canvas.id, {
      type: 'edit-frame-html',
      frameId: frame.id,
      ifUpdatedAt: frame.updatedAt,
      inbox: { incarnation: r.incarnation, id: r.id, generation, receipt, commentId: c.id },
      find: 'Initial',
      replace: 'Changed',
      inline: 'mcp',
      actor: { name: 'Editor', kind: 'agent', color: 'blue' },
    }).catch((e) => ({ ok: false, error: String(e) }))
    if (!large) {
      await interrupt()
      release!()
      await ahead
    }
    const answer = await result
    const after = await stored(frame.id)
    const allowed = mode === 'control' || mode === 'heartbeat'
    expect(answer.ok).toBe(allowed)
    expect(after.html.includes('Changed')).toBe(allowed)
    expect(after.version === before.version).toBe(!allowed)
    expect(hit).toBe(true)
  } finally {
    await client.close()
    await server.close()
  }
})
