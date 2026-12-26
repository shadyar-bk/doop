import { it, expect, vi } from 'vitest'
import type { Request, Response } from 'express'
import type { LocalHarnessRequest } from '../server/localAgentRuns.ts'
const state = vi.hoisted(() => ({ edit: true, ban: false, arrive: () => {}, lookup: async () => {}, worker: vi.fn() }))
// Invoke the registered tool handler directly, without a socket or an MCP client.
vi.mock('@modelcontextprotocol/sdk/server/index.js', async () => {
  const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
  return {
    Server: class {
      call!: ToolCall
      setRequestHandler(schema: unknown, handler: ToolCall) {
        if (schema === CallToolRequestSchema) this.call = handler
      }
      connect(transport: { call: ToolCall }) {
        transport.call = this.call
      }
    },
  }
})
type ToolCall = (request: { params: { name: string; arguments: { seq: number } } }) => Promise<unknown>
vi.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: class {
    call!: ToolCall
    handleRequest(req: { seq: number }) {
      const call = this.call({ params: { name: 'create_frame', arguments: { seq: req.seq } } })
      state.arrive()
      return call
    }
  },
}))
vi.mock('../server/access.ts', () => ({
  canEditCanvas: (u: string, c: { id: string }) => u === 'alice' && c.id === 'A' && state.edit,
}))
vi.mock('../server/auth.ts', () => ({
  isBanned: async () => {
    await state.lookup()
    return state.ban
  },
}))
vi.mock('../server/store.ts', () => ({ store: { load: async (id: string) => ({ id }) } }))
vi.mock('../server/actions.ts', () => ({}))
vi.mock('../server/accessReads.ts', () => ({}))
vi.mock('../server/analytics.ts', () => ({}))
vi.mock('../server/resident.ts', () => ({ onFeedback: () => {} }))
vi.mock('../server/localAgentPreferences.ts', () => ({}))
vi.mock('../server/cliAgentPreferences.ts', () => ({}))
vi.mock('undici', () => ({
  Agent: class {
    async close() {}
  },
  fetch: state.worker,
}))
import { localAgentRuns as local } from '../server/localAgentRuns.ts'
import { geminiCloudRuns as cloud } from '../server/geminiCloudRuns.ts'
import { handleLocalAgentMcp } from '../server/localAgent.ts'
import { handleGeminiCloudMcp } from '../server/geminiCloudMcp.ts'
import { GEMINI_CLOUD_TIMEOUT_MS } from '../shared/geminiCloud.ts'
function gate() {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  return { open, wait }
}
for (const kind of ['local', 'cloud']) {
  const gem = kind === 'cloud'
  for (const scenario of [
    'success',
    'revoke',
    'ban',
    'closing',
    'cancel',
    'timeout',
    'rejectFirst',
    ...(gem ? ['lookupClose', 'lookupCancel', 'lookupTimeout', 'lookupRevoke', 'lookupBan'] : []),
  ]) {
    it(kind + ' ' + scenario, async () => {
      const first = gate(),
        started = gate(),
        queued = gate(),
        finish = gate(),
        checking = gate(),
        answer = gate()
      const worker = { url: 'http://fixture.invalid', token: 'x'.repeat(32) }
      const abort = new AbortController()
      const writes: number[] = []
      let job: { id: string; token: string },
        cancel = false
      state.edit = true
      state.ban = false
      state.lookup = async () => {}
      state.arrive = () => {}
      vi.stubEnv('DOOP_GEMINI_CLOUD_WORKERS', JSON.stringify({ alice: worker }))
      state.worker.mockImplementation(async (_: unknown, opts: { body: string; signal: AbortSignal }) => {
        job = JSON.parse(opts.body)
        opts.signal.addEventListener('abort', finish.open)
        await finish.wait
        return { ok: true, json: async () => ({ success: true, text: 'done' }) }
      })
      const runs = gem ? cloud : local
      const harness: LocalHarnessRequest = {
        canvasId: 'A',
        prompt: 'fixture',
        system: 'fixture',
        maxTurns: 4,
        signal: abort.signal,
        isCanceled: () => cancel,
        tools: [{ name: 'create_frame', input_schema: { type: 'object' as const } }],
        execute: async (b) => {
          const { seq } = b.input as { seq: number }
          if (seq === 1) {
            started.open()
            await first.wait
            if (scenario === 'rejectFirst') throw Error('first failed')
          }
          writes.push(seq)
          return { type: 'tool_result' as const, tool_use_id: b.id, content: 'done' }
        },
      }
      const result = gem ? cloud.start('alice', worker, harness) : local.start('alice', { model: 'default' }, harness)
      if (!gem) job = local.poll('alice', 'device')!
      const call = (seq: number) =>
        (gem ? handleGeminiCloudMcp : handleLocalAgentMcp)(
          {
            method: 'POST',
            seq,
            params: { id: job.id },
            headers: { authorization: 'Bearer ' + job.token },
          } as unknown as Request<{ id: string }>,
          { on: vi.fn() } as unknown as Response,
        ).then(
          () => 'ok',
          (e) => String(e.message),
        )
      const close = () => {
        finish.open()
        if (!gem) void local.finish(job.id, 'alice', 'device', { success: true, text: 'done' })
      }
      const expire = () => {
        if (gem) vi.spyOn(Date, 'now').mockReturnValue(Date.now() + GEMINI_CLOUD_TIMEOUT_MS)
        else void local.expire(Date.now() + GEMINI_CLOUD_TIMEOUT_MS + 1)
      }
      try {
        const a = call(1)
        await started.wait
        state.arrive = queued.open
        const b = call(2)
        await queued.wait
        if (scenario === 'revoke') state.edit = false
        if (scenario === 'ban') state.ban = true
        if (scenario === 'closing') close()
        if (scenario === 'cancel') {
          cancel = true
          abort.abort()
        }
        if (scenario === 'timeout') expire()
        if (scenario.startsWith('lookup'))
          state.lookup = async () => {
            checking.open()
            await answer.wait
          }
        if (gem && ['closing', 'cancel'].includes(scenario))
          await vi.waitFor(() => expect(runs.authorized(job.id, job.token)).toBeUndefined())
        first.open()
        if (scenario.startsWith('lookup')) {
          await checking.wait
          if (scenario === 'lookupClose') {
            close()
            await vi.waitFor(() => expect(runs.authorized(job.id, job.token)).toBeUndefined())
          }
          if (scenario === 'lookupCancel') {
            cancel = true
            abort.abort()
            await vi.waitFor(() => expect(runs.authorized(job.id, job.token)).toBeUndefined())
          }
          if (scenario === 'lookupTimeout') expire()
          if (scenario === 'lookupRevoke') state.edit = false
          if (scenario === 'lookupBan') state.ban = true
          answer.open()
        }
        const outcome = [await a, await b]
        if (['revoke', 'ban', 'lookupRevoke', 'lookupBan'].includes(scenario)) {
          state.edit = true
          state.ban = false
          outcome.push(await call(3))
        }
        close()
        await result

        const secondAllowed = ['success', 'rejectFirst'].includes(scenario)
        expect(writes).toEqual(
          scenario === 'rejectFirst' ? [2] : secondAllowed ? [1, 2] : outcome.length === 3 ? [1, 3] : [1],
        )
        expect(outcome[1] === 'ok').toBe(secondAllowed)
        if (outcome.length === 3) expect(outcome[2]).toBe('ok')
      } finally {
        first.open()
        answer.open()
        close()
        await result
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
      }
    })
  }
}
