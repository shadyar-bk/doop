import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../cli/doop/context.ts'
import { wait } from '../cli/doop/wait.ts'
import * as actions from '../server/actions.ts'
import { buildMcpServer } from '../server/mcp.ts'
import { store } from '../server/store.ts'
import type { Canvas, Frame, TaskFeedback } from '../shared/types.ts'

/* A tool annotated readOnlyHint: true must not write. Claiming human feedback
 * writes (deliveredAt, claimedBy, a broadcast), so reads only announce it and
 * the tools that change the canvas keep claiming. */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', () => ({
  readCanvas: async () => undefined,
  readTasks: async () => ({ tasks: [], feedback: [] }),
  refreshAssetRefs: () => {},
  saveFrame: () => {},
  saveCanvas: () => {},
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  readComments: async () => [],
  hasOpenAgentComments: async () => false,
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
}))
vi.mock('../server/resident.ts', () => ({ onFeedback: () => {} }))

const OWNER_ID = 'owner-1'

const FRAME: Frame = {
  id: 'f1',
  canvasId: 'c1',
  name: 'Hero',
  html: '<h1>Hi</h1>',
  x: 0,
  y: 0,
  width: 640,
  height: 480,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}

const CANVAS: Canvas = { id: 'c1', name: 'Feedback', ownerId: OWNER_ID, createdAt: 0, updatedAt: 0, frames: [FRAME] }

const FEEDBACK: TaskFeedback = {
  id: 'fb1',
  taskId: 't1',
  canvasId: CANVAS.id,
  agentName: 'Claude',
  from: 'alice',
  text: 'make the accent warmer',
  at: 1,
}

async function connect() {
  const server = buildMcpServer('Test Owner', OWNER_ID)
  const client = new Client({ name: 'doop-read-only-feedback-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[] }
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

beforeEach(() => {
  vi.restoreAllMocks()
  /* in memory, as the tool's entry point opens it */
  store.init([CANVAS])
  vi.spyOn(store, 'getCanvas').mockImplementation((id: string) => (id === CANVAS.id ? CANVAS : undefined))
  vi.spyOn(store, 'getFrame').mockImplementation((id: string) => (id === FRAME.id ? FRAME : undefined))
  vi.spyOn(actions, 'heartbeatAgent').mockImplementation(() => {})
  vi.spyOn(actions, 'tasks').mockResolvedValue([])
})

describe('human feedback on read-only MCP tools', () => {
  it.each([
    ['get_canvas', { canvas_id: CANVAS.id, agent_name: 'Claude' }],
    ['get_frame', { frame_id: FRAME.id, agent_name: 'Claude' }],
  ])('%s announces open feedback without claiming it', async (tool, args) => {
    vi.spyOn(actions, 'openFeedbackFor').mockResolvedValue([FEEDBACK])
    const take = vi.spyOn(actions, 'takeFeedbackFor')
    const { client, close } = await connect()
    try {
      const raw = await callText(client, tool, args)
      expect(take).not.toHaveBeenCalled()
      expect(raw).toContain('HUMAN FEEDBACK — 1 open request')
      expect(raw).toContain('get_feedback')
      expect(raw).not.toContain(FEEDBACK.text)
    } finally {
      await close()
    }
  })

  it('still claims and delivers feedback on a tool that changes the canvas', async () => {
    vi.spyOn(actions, 'updateFrame').mockReturnValue(FRAME)
    const take = vi.spyOn(actions, 'takeFeedbackFor').mockResolvedValue([FEEDBACK])
    const { client, close } = await connect()
    try {
      const raw = await callText(client, 'edit_frame_html', {
        frame_id: FRAME.id,
        old_str: 'Hi',
        new_str: 'Hello',
        agent_name: 'Claude',
      })
      expect(take).toHaveBeenCalledWith(
        CANVAS.id,
        expect.objectContaining({ name: 'Claude', agentKey: expect.any(String) }),
      )
      expect(raw).toContain(FEEDBACK.text)
    } finally {
      await close()
    }
  })

  it.each([
    ['create_canvas_page', { canvas_id: CANVAS.id, name: 'Mobile', agent_name: 'Claude' }],
    ['update_canvas', { canvas_id: CANVAS.id, name: 'Checkout', agent_name: 'Claude' }],
    [
      'set_canvas_pages',
      {
        canvas_id: CANVAS.id,
        expectedPages: [{ id: 'c1:page1', name: 'Page 1' }],
        pages: [{ id: 'c1:page1', name: 'Main' }],
        agent_name: 'Claude',
      },
    ],
    ['set_page_background', { canvas_id: CANVAS.id, color: '#1e1e1e', agent_name: 'Claude' }],
    ['set_prototype_start', { canvas_id: CANVAS.id, frame_id: FRAME.id, agent_name: 'Claude' }],
  ])('%s claims and delivers feedback like every other write', async (tool, args) => {
    const page = { id: 'c1:page2', name: 'Mobile' }
    vi.spyOn(actions, 'createCanvasPage').mockReturnValue({ page, pages: [{ id: 'c1:page1', name: 'Page 1' }, page] })
    vi.spyOn(actions, 'setCanvasPages').mockImplementation((_id, pages) => pages)
    vi.spyOn(actions, 'renameCanvas').mockReturnValue(CANVAS)
    vi.spyOn(actions, 'setPageBackground').mockReturnValue([{ id: 'c1:page1', name: 'Page 1' }])
    vi.spyOn(actions, 'setFlowStart').mockReturnValue([{ id: 'c1:page1', name: 'Page 1', startFrameId: FRAME.id }])
    const take = vi.spyOn(actions, 'takeFeedbackFor').mockResolvedValue([FEEDBACK])
    const { client, close } = await connect()
    try {
      const raw = await callText(client, tool, args)
      expect(take).toHaveBeenCalledWith(
        CANVAS.id,
        expect.objectContaining({ name: 'Claude', agentKey: expect.any(String) }),
      )
      expect(raw).toContain(FEEDBACK.text)
    } finally {
      await close()
    }
  })
})

describe('openFeedbackFor', () => {
  it('lists what takeFeedbackFor would claim and leaves it unclaimed', async () => {
    const entry: TaskFeedback = { ...FEEDBACK, id: 'fb-real', canvasId: 'c-open' }
    const empty = new Map()
    actions.hydrateLogs({
      tasks: empty,
      feedback: new Map([['c-open', [entry]]]),
      decisions: empty,
      proposals: empty,
    })
    expect((await actions.openFeedbackFor('c-open', { name: 'Claude' })).map((f) => f.id)).toEqual(['fb-real'])
    expect(entry.deliveredAt).toBeUndefined()
    expect((await actions.takeFeedbackFor('c-open', { name: 'Claude' })).map((f) => f.id)).toEqual(['fb-real'])
    expect(entry.claimedBy).toBe('Claude')
    expect(await actions.openFeedbackFor('c-open', { name: 'Claude' })).toEqual([])
  })
})

it('recovers a dropped feedback reply only for the same agent, canvas and poll', async () => {
  const entry = { ...FEEDBACK }
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map([[CANVAS.id, [entry]]]),
    decisions: new Map(),
    proposals: new Map(),
  })
  const { client, close } = await connect()
  const claim_id = crypto.randomUUID()
  const poll = async (id: string, agent = 'Claude') =>
    JSON.parse(await callText(client, 'get_feedback', { canvas_id: CANVAS.id, agent_name: agent, claim_id: id }))
  try {
    const original = await poll(claim_id)
    expect(original).toMatchObject({ feedback: [{ text: FEEDBACK.text }], replayed: false })
    const assigned = entry.deliveredAt
    expect(assigned).toBeDefined()
    expect(await poll(claim_id, 'Rival')).toMatchObject({ feedback: [], replayed: false })
    expect(await poll(crypto.randomUUID())).toMatchObject({ feedback: [], replayed: false })
    expect(await poll(claim_id)).toEqual({ ...original, replayed: true })
    expect(entry.deliveredAt).toBe(assigned)
    expect(await actions.pollFeedback('other', { name: 'Claude' }, claim_id)).toEqual({ feedback: [], replayed: false })
  } finally {
    await close()
  }
})

it('isolates same-name agents and never adds later work to an empty receipt', async () => {
  const canvas = 'c-isolated'
  const agent = { name: 'Claude', agentKey: 'first' }
  const other = { name: 'Claude', agentKey: 'second' }
  const id = crypto.randomUUID()
  const poll = (actor: typeof agent) => actions.pollFeedback(canvas, actor, id)
  expect(await poll(other)).toEqual({ feedback: [], replayed: false })
  const entry = { ...FEEDBACK, canvasId: canvas }
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map([[canvas, [entry]]]),
    decisions: new Map(),
    proposals: new Map(),
  })
  const attempts = await Promise.all([poll(agent), poll(agent)])
  expect(attempts.map((result) => result.replayed)).toEqual(expect.arrayContaining([false, true]))
  for (const attempt of attempts) expect(attempt.feedback).toEqual([entry])
  expect(await poll(other)).toEqual({ feedback: [], replayed: true })
  await actions.failTaskFeedback(canvas, entry.id, 'interrupted')
  await expect(poll(agent)).rejects.toThrow('no longer available')
})

it('does not confirm a missing receipt even after a second lost reply', async () => {
  const id = crypto.randomUUID()
  const recover = () => actions.pollFeedback('missing', { name: 'Claude' }, id, true)
  expect(await recover()).toEqual({ feedback: [], replayed: false })
  expect(await recover()).toEqual({ feedback: [], replayed: false })
})

it('returns a lost claim once through doop wait, then times out on genuinely empty polls', async () => {
  const entry = { ...FEEDBACK }
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map([[CANVAS.id, [entry]]]),
    decisions: new Map(),
    proposals: new Map(),
  })
  const { client, close } = await connect()
  const context = {
    canvasId: () => CANVAS.id,
    connection: { agentName: 'Claude', server: 'https://example.invalid' },
    flags: { feedback: true, timeout: '5s' },
    warnings: [],
  } as unknown as Context
  const ids: string[] = []
  vi.useFakeTimers({ now: 100 })
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    const { params } = JSON.parse(String(options.body))
    const result = await client.callTool(params)
    ids.push(params.arguments.claim_id)
    if (ids.length === 1) throw Error('lost reply')
    return Response.json({ result })
  })
  try {
    const first = wait(context)
    await vi.advanceTimersByTimeAsync(5000)
    expect((await first).data).toMatchObject({ feedback: [{ text: FEEDBACK.text }] })
    expect(entry.deliveredAt).toBe(100)
    const next = wait(context)
    await vi.advanceTimersByTimeAsync(5000)
    expect((await next).exitCode).toBe(6)
    expect(ids).toHaveLength(4)
    expect(ids[0]).toBe(ids[1])
    expect(new Set(ids).size).toBe(3)
    expect(context.warnings).toEqual([])
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    await close()
  }
})

it('leaves new feedback open when a lost reply has no matching receipt', async () => {
  const entry = { ...FEEDBACK, id: 'new', text: 'New request' }
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map([[CANVAS.id, [entry]]]),
    decisions: new Map(),
    proposals: new Map(),
  })
  const { client, close } = await connect()
  const poll = async (claim_id: string | undefined, retry: boolean) =>
    JSON.parse(await callText(client, 'get_feedback', { canvas_id: CANVAS.id, agent_name: 'Claude', claim_id, retry }))
  try {
    const lost = crypto.randomUUID()
    for (const id of [lost, lost, undefined]) {
      const result = await poll(id, true)
      expect(entry.deliveredAt).toBeUndefined()
      expect(entry.claimedBy).toBeUndefined()
      expect(result).toMatchObject({ feedback: [], replayed: false, note: expect.stringContaining('unknown') })
    }
    expect(await poll(crypto.randomUUID(), false)).toMatchObject({ feedback: [{ text: entry.text }] })
    expect(await poll(crypto.randomUUID(), false)).toMatchObject({ feedback: [] })
  } finally {
    await close()
  }
})
