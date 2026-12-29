import { setImmediate } from 'node:timers/promises'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { Request, Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses.ts'
import { workspaces, workspaceMembers, canvases } from '../server/db/schema.ts'
import { waitForWrites } from '../server/db/writes/lifecycle.ts'
import { reportError } from '../server/errorReports.ts'
import { openTransaction } from '../server/journal.ts'
import { notSaved, undoRequest } from '../server/middleware/errors.ts'
import {
  frameStatusesOf,
  getWorkspace,
  hydrateWorkspaces,
  onFrameStatusesChanged,
  workspacesRouter,
} from '../server/workspaces.ts'

type Row = Partial<typeof workspaces.$inferSelect>
const rows = new Map<string, Row>()
const writes: Row[] = []
const counts = vi.fn(async () => [{ id: 'w', n: 3 }])
const changes: string[] = []

/* Release the second write first. If the route queues it, its turn comes with storage
   already ready. If both ran together the first will overwrite it. */
function hold() {
  let finish!: (ok: boolean) => void
  const ready = new Promise<boolean>((resolve) => {
    finish = resolve
  })
  return { ready, finish }
}
let gates: ReturnType<typeof hold>[]
vi.mock('../server/db/index.ts', () => ({
  db: {
    select: () => ({
      from(table: unknown) {
        if (table === workspaces) return structuredClone([...rows.values()])
        if (table === workspaceMembers)
          return [...rows.keys()].map((workspaceId) => ({ workspaceId, userId: 'owner', role: 'owner' }))
        if (table === canvases) return { where: () => ({ groupBy: counts }) }
        throw Error('unexpected read')
      },
    }),
    update: () => ({
      set: (patch: Row) => ({
        where(condition: SQL) {
          const [id] = new PgDialect().sqlToQuery(condition).params as string[]
          const gate = gates[writes.length]
          writes.push(patch)
          const saved = (gate?.ready ?? Promise.resolve(true)).then((ok) => {
            if (!ok) throw Error('storage refused')
            const row = rows.get(id!)
            if (!row) return []
            Object.assign(row, patch)
            return [{ id }]
          })
          return Object.assign(saved, { returning: () => saved })
        },
      }),
    }),
  },
}))
vi.mock(import('../server/errorReports.ts'), async (original) => ({ ...(await original()), reportError: vi.fn() }))

/* As in requestOperation, commit when the response starts and undo on a thrown error. */
function request(body: object, id = 'w') {
  const transaction = openTransaction()
  const statuses = 'statuses' in body
  const req = {
    method: statuses ? 'PUT' : 'PATCH',
    url: statuses ? `/${id}/frame-statuses` : `/${id}`,
    user: { id: 'owner' },
    body,
  } as unknown as Request
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const response = {
      locals: { writes: transaction },
      statusCode: 200,
      status(code: number) {
        this.statusCode = code
        return this
      },
      json(body: unknown) {
        transaction.commit()
        resolve({ status: this.statusCode, body })
        return this
      },
    }
    const res = response as unknown as Response
    transaction.run(() =>
      workspacesRouter(req, res, (error) => undoRequest(error, req, res, (err) => notSaved(err, req, res, reject))),
    )
  })
}

beforeEach(async () => {
  rows.clear()
  for (const id of ['w', 'other'])
    rows.set(id, { id, name: 'Before', ownerId: 'owner', frameStatuses: null, updatedAt: 1 })
  gates = [hold(), hold()]
  writes.length = 0
  changes.length = 0
  vi.mocked(reportError).mockClear()
  await hydrateWorkspaces()
  onFrameStatusesChanged((id) => changes.push(frameStatusesOf(id)[0]!.name))
})

const list = (name: string) => DEFAULT_FRAME_STATUSES.map((s, i) => (i ? s : { ...s, name }))
const refused = { status: 503, body: { code: 'not_saved' } }

describe.each(['name', 'statuses'])('workspace %s', (field) => {
  const status = field === 'statuses'
  const edit = (name: string) => request(status ? { statuses: list(name) } : { name })
  const value = () => (status ? frameStatusesOf('w')[0]!.name : getWorkspace('w')!.name)
  const before = status ? 'Draft' : 'Before'
  const success = (name: string) => ({ status: 200, body: status ? { frameStatuses: list(name) } : { name } })

  it('reports a failed save without changing memory or notifying listeners', async () => {
    const result = edit('First')
    const pending = await Promise.race([result, setImmediate('waiting')])
    const visible = value()
    const updatedAt = getWorkspace('w')!.updatedAt
    gates[0]!.finish(false)
    const answer = await result
    await waitForWrites()
    const after = value()
    await hydrateWorkspaces()
    expect({ pending, visible, answer, after, reload: value(), changes, writes: writes.length }).toMatchObject({
      pending: 'waiting',
      visible: before,
      answer: refused,
      after: before,
      reload: before,
      changes: [],
      writes: 1,
    })
    expect(updatedAt).toBe(1)
    expect(getWorkspace('w')!.updatedAt).toBe(1)
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it.each(['first', 'second'])('keeps the latest edit when storage is ready for the %s edit first', async (ready) => {
    const first = edit('First')
    const second = edit('Second')
    await setImmediate()
    const started = writes.length
    gates[ready === 'first' ? 0 : 1]!.finish(true)
    await setImmediate()
    gates[ready === 'first' ? 1 : 0]!.finish(true)
    const answers = await Promise.all([first, second])
    await waitForWrites()
    const after = value()
    await hydrateWorkspaces()
    expect({ started, after, reload: value(), changes, writes: writes.length }).toEqual({
      started: 1,
      after: 'Second',
      reload: 'Second',
      changes: status ? ['First', 'Second'] : [],
      writes: 2,
    })
    expect(answers).toMatchObject([success('First'), success('Second')])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('continues after a refusal and keeps the last good save if the next one fails', async () => {
    gates.push(hold())
    const first = edit('First')
    const second = edit('Second')
    const third = edit('Third')
    gates[0]!.finish(false)
    gates[1]!.finish(true)
    gates[2]!.finish(false)
    const answers = await Promise.all([first, second, third])
    await waitForWrites()
    const after = value()
    await hydrateWorkspaces()
    expect({ after, reload: value(), changes, writes: writes.length }).toEqual({
      after: 'Second',
      reload: 'Second',
      changes: status ? ['Second'] : [],
      writes: 3,
    })
    expect(answers).toMatchObject([refused, success('Second'), refused])
    expect(reportError).toHaveBeenCalledTimes(2)
  })
})

it('lets another workspace save while the first waits', async () => {
  const first = request({ name: 'First' })
  const other = request({ name: 'Other' }, 'other')
  gates[1]!.finish(true)
  await setImmediate()
  const visible = [getWorkspace('w')!.name, getWorkspace('other')!.name]
  gates[0]!.finish(true)
  await Promise.all([first, other])
  await hydrateWorkspaces()
  expect(visible).toEqual(['Before', 'Other'])
  expect([getWorkspace('w')!.name, getWorkspace('other')!.name]).toEqual(['First', 'Other'])
  expect(writes).toHaveLength(2)
})

it('returns to the defaults only after saving the reset', async () => {
  gates[0]!.finish(true)
  await request({ statuses: list('First') })
  const reset = request({ statuses: null })
  await setImmediate()
  const pending = [...changes]
  gates[1]!.finish(true)
  expect(await reset).toMatchObject({ status: 200, body: { frameStatusesCustom: false } })
  await hydrateWorkspaces()
  expect(pending).toEqual(['First'])
  expect(changes).toEqual(['First', 'Draft'])
  expect(getWorkspace('w')!.frameStatuses).toBeNull()
  expect(writes).toHaveLength(2)
})

const combined = { name: 'Team', libraryPublish: 'admins', approvals: 'approvers', personalCanvases: 'off' }

it('does not start a combined request’s policy changes if the rename fails', async () => {
  gates[0]!.finish(false)
  gates[1]!.finish(true)
  const result = await request(combined)
  await waitForWrites()
  expect(writes).toHaveLength(1)
  expect(result).toMatchObject(refused)
  expect(getWorkspace('w')).toMatchObject({
    name: 'Before',
    libraryPublish: 'everyone',
    approvals: 'editors',
    personalCanvases: 'allowed',
  })
})

it('validates the whole request first and preserves its policy updates on success', async () => {
  expect(await request({ ...combined, linkSharing: 'invalid' })).toMatchObject({ status: 400 })
  expect(writes).toHaveLength(0)
  gates[0]!.finish(true)
  gates[1]!.finish(true)
  expect(await request(combined)).toMatchObject({ status: 200, body: { ...combined, canvasCount: 3 } })
  await waitForWrites()
  await hydrateWorkspaces()
  expect(getWorkspace('w')).toMatchObject(combined)
  expect(writes).toHaveLength(4)
})

it('keeps the saved name and existing error response if a later approval change fails', async () => {
  gates[0]!.finish(true)
  gates[1]!.finish(false)
  const result = await request({ name: 'Team', approvals: 'approvers' })
  expect(result.status).toBe(500)
  await hydrateWorkspaces()
  expect(getWorkspace('w')).toMatchObject({ name: 'Team', approvals: 'editors' })
  expect(writes).toHaveLength(2)
})

it('leaves the list untouched if reading the reply’s canvas count fails', async () => {
  counts.mockRejectedValueOnce(new Error('count failed'))
  gates[0]!.finish(true)
  expect(await request({ statuses: list('First') })).toMatchObject(refused)
  expect(writes).toHaveLength(0)
  expect(getWorkspace('w')!.frameStatuses).toBeNull()
  expect(changes).toEqual([])
})

it('refuses a status change when the workspace disappeared during the write', async () => {
  const result = request({ statuses: list('First') })
  await setImmediate()
  rows.delete('w')
  gates[0]!.finish(true)
  expect(await result).toMatchObject(refused)
  expect(changes).toEqual([])
  await hydrateWorkspaces()
  expect(getWorkspace('w')).toBeUndefined()
})
