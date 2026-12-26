import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask } from '../shared/types.ts'
import type { AgentTurnRequest } from '../server/agentModel.ts'

const mocks = vi.hoisted(() => ({ pickModel: vi.fn() }))

vi.mock('../server/db/persist.ts', () => ({
  readCanvas: async () => undefined,
  readTasks: async () => ({ tasks: [], feedback: [] }),
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  readComments: async () => [],
  hasOpenAgentComments: async () => false,
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
}))
vi.mock('../server/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))

const actions = await import('../server/actions.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const AGENT = roleName(DEFAULT_ROLE_ID)
const CANVAS = 'canvas-stop'

function card(id: string): AgentTask {
  return {
    id,
    agentName: '',
    color: '#000',
    status: `card ${id}`,
    startedAt: 1000,
    queuedBy: 'Ann',
    queuedByUserId: 'ann',
    stage: 0,
  }
}

function seed(tasks: AgentTask[]) {
  actions.hydrateLogs({
    tasks: new Map([[CANVAS, tasks]]),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
}

const cardById = async (id: string) => (await actions.tasks(CANVAS)).find((t) => t.id === id)!

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.pickModel.mockReset()
})

it('keeps a stopped card unchanged when its sibling receives a reply', async () => {
  seed([card('a'), card('b')])
  await actions.takeQueuedCardsFor(CANVAS, AGENT)
  await actions.stopCard(CANVAS, 'a', 'Bob')
  await actions.recordWorkReply(CANVAS, { cardIds: ['a', 'b'], feedbackIds: [] }, 'done', 'model')
  expect((await cardById('a')).reply).toBeUndefined()
  expect((await cardById('a')).ranOn).toBeUndefined()
  expect((await cardById('b')).reply).toBe('done')
})

describe('stopping a card', () => {
  it('pauses a running card with who stopped it, and Retry starts it over', async () => {
    seed([card('c1')])
    await actions.takeQueuedCardsFor(CANVAS, AGENT)
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    expect(await cardById('c1')).toMatchObject({ failureReason: 'Stopped by Bob.' })
    expect((await cardById('c1')).failedAt).toBeTypeOf('number')

    await actions.retryCard(CANVAS, 'c1', 'Bob')
    expect((await cardById('c1')).failedAt).toBeUndefined()
    expect((await cardById('c1')).agentName).toBe('')
  })

  it('leaves a finished card alone', async () => {
    seed([card('c1')])
    await actions.completeCard(CANVAS, 'c1')
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    expect((await cardById('c1')).failedAt).toBeUndefined()
  })

  it('ignores an old reply and handoff after the same agent claims the retry', async () => {
    seed([{ ...card('c1'), pipeline: [DEFAULT_ROLE_ID, DEFAULT_ROLE_ID] }])
    const old = Symbol()
    const current = Symbol()
    const actor = { name: AGENT, kind: 'agent' as const, color: '#000' }
    await actions.takeQueuedCardsFor(CANVAS, AGENT, undefined, undefined, old)
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await actions.retryCard(CANVAS, 'c1', 'Bob')
    await actions.takeQueuedCardsFor(CANVAS, AGENT, undefined, undefined, current)

    await actions.recordWorkReply(CANVAS, { cardIds: ['c1'], feedbackIds: [], claim: old }, 'Old answer', 'Test')
    await actions.advanceCard(CANVAS, 'c1', actor, old)
    await actions.failCard(CANVAS, 'c1', 'Old failure', old)
    const retried = await cardById('c1')
    expect(retried).toMatchObject({ stage: 0, agentName: AGENT })
    expect(retried.reply).toBeUndefined()
    expect(retried.failedAt).toBeUndefined()
    await actions.advanceCard(CANVAS, 'c1', actor, current)
    expect((await cardById('c1')).stage).toBe(1)
  })

  it('is never handed down the pipeline by the run that was working it', async () => {
    seed([{ ...card('c1'), pipeline: [DEFAULT_ROLE_ID, DEFAULT_ROLE_ID] }])
    await actions.takeQueuedCardsFor(CANVAS, AGENT)
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await actions.advanceCard(CANVAS, 'c1', { name: AGENT, kind: 'agent', color: '#000' })
    expect(await cardById('c1')).toMatchObject({ stage: 0, failureReason: 'Stopped by Bob.' })
  })
})

it('keeps the agent reply on the card and out of run logs', async () => {
  seed([card('c1')])
  const marker = 'synthetic-private-reply-8246'
  const runHarness = vi.fn().mockResolvedValue({ success: true, text: marker })
  mocks.pickModel.mockResolvedValue({
    provider: 'claude-local',
    label: 'Test',
    userId: 'ann',
    runHarness,
    run: vi.fn(),
  })
  const resident = await import('../server/resident.ts')
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    resident.onFeedback(CANVAS)
    await vi.waitFor(async () => expect((await cardById('c1')).reply).toBe(marker))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[resident] run end'))
    expect(JSON.stringify(log.mock.calls)).not.toContain(marker)
  } finally {
    log.mockRestore()
  }
})

describe('a run whose card is stopped', () => {
  it('aborts the model turn in flight and does not complete the card', async () => {
    seed([card('c1')])
    let signal: AbortSignal | undefined
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    const run = vi.fn(
      (req: AgentTurnRequest) =>
        new Promise((_, reject) => {
          signal = req.signal
          req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          started()
        }),
    )
    mocks.pickModel.mockResolvedValue({ provider: 'anthropic', label: 'Test', userId: 'ann', run })

    const resident = await import('../server/resident.ts')
    resident.onFeedback(CANVAS)
    await running
    expect((await cardById('c1')).agentName).toBe(AGENT)

    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await vi.waitFor(() => expect(signal?.aborted).toBe(true))
    /* the run lets go: the agent's status clears, the card stays stopped */
    await vi.waitFor(async () =>
      expect((await actions.tasks(CANVAS)).some((t) => t.agentName === AGENT && !t.queuedBy && !t.endedAt)).toBe(false),
    )
    expect(run).toHaveBeenCalledTimes(1)
    expect(await cardById('c1')).toMatchObject({ failureReason: 'Stopped by Bob.' })
    expect((await cardById('c1')).endedAt).toBeUndefined()
  })

  it('runs a retried card separately when the original batch fails', async () => {
    seed([card('a'), card('b')])
    let finish!: () => void
    const pending = new Promise<void>((resolve) => (finish = resolve))
    const runHarness = vi
      .fn()
      .mockImplementationOnce(async () => {
        await pending
        return { success: false, fromDoop: true, text: 'Original failure' }
      })
      .mockResolvedValue({ success: false, fromDoop: true, text: 'Retry failure' })
    mocks.pickModel.mockResolvedValue({ provider: 'claude-local', label: 'Test', userId: 'ann', runHarness })

    const resident = await import('../server/resident.ts')
    resident.onFeedback(CANVAS)
    try {
      await vi.waitFor(() => expect(runHarness).toHaveBeenCalledOnce())
      expect((await cardById('a')).agentName).toBe(AGENT)
      expect((await cardById('b')).agentName).toBe(AGENT)
      await actions.stopCard(CANVAS, 'a', 'Bob')
      await actions.stopCard(CANVAS, 'a', 'Bob')
      const input = { retry: 'a' }
      const plan = await actions.planSubmission(CANVAS, 'Bob', input)
      if (plan?.action !== 'retry') throw new Error('expected a retry')
      await actions.startSubmission(CANVAS, 'Bob', input, plan)
      expect((await cardById('a')).failedAt).toBeUndefined()
      expect(runHarness.mock.calls[0]![0].signal.aborted).toBe(false)
    } finally {
      finish()
    }

    await vi.waitFor(async () => expect((await cardById('b')).failureReason).toBe('Original failure'))
    await vi.waitFor(() => expect(runHarness).toHaveBeenCalledTimes(2))
    expect(runHarness.mock.calls[1]![0].prompt).toContain('card a')
    expect(runHarness.mock.calls[1]![0].prompt).not.toContain('card b')
    await vi.waitFor(async () => expect((await cardById('a')).failureReason).toBe('Retry failure'))
    expect((await cardById('b')).failureReason).toBe('Original failure')
  })

  it('stays stopped when Retry lands before the stopped run has let go', async () => {
    seed([card('c1')])
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    let finishTool!: () => void
    const pendingTool = new Promise<void>((resolve) => (finishTool = resolve))
    /* the first run is a harness still waiting on a tool call when it is
       stopped; the retried card's run never returns */
    const runHarness = vi
      .fn()
      .mockImplementationOnce(async (req: { signal?: AbortSignal }) => {
        started()
        await new Promise((resolve) => req.signal?.addEventListener('abort', resolve))
        await pendingTool
        return { success: false, text: 'Task stopped.' }
      })
      .mockImplementation(() => new Promise(() => {}))
    mocks.pickModel.mockResolvedValue({
      provider: 'claude-local',
      label: 'Test',
      userId: 'ann',
      runHarness,
      run: vi.fn(),
    })

    const resident = await import('../server/resident.ts')
    resident.onFeedback(CANVAS)
    await running
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await vi.waitFor(() => expect(runHarness.mock.calls[0]?.[0].signal.aborted).toBe(true))
    await actions.retryCard(CANVAS, 'c1', 'Bob')
    finishTool()

    /* the retried card is picked up afresh instead of failed by the old run */
    await vi.waitFor(() => expect(runHarness).toHaveBeenCalledTimes(2))
    expect((await cardById('c1')).failedAt).toBeUndefined()
  })
})
