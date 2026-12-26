import { afterEach, expect, it, vi } from 'vitest'
import { wait } from '../cli/doop/wait.ts'
import type { Context } from '../cli/doop/context.ts'

const feedback = [{ from: 'Reviewer', text: 'Move it' }]
const context = {
  canvasId: () => 'canvas',
  connection: { agentName: 'Agent', server: 'https://example.invalid' },
  flags: { feedback: true, timeout: '5s' },
  warnings: [],
} as unknown as Context

afterEach(() => {
  context.warnings.length = 0
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function poll(reply: (id: string) => unknown, timeout = '5s') {
  vi.useFakeTimers({ now: 100 })
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    const result = reply(JSON.parse(String(options.body)).params.arguments.claim_id)
    return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify(result) }] } })
  })
  return wait({ ...context, flags: { feedback: true, timeout } })
}

it.each(['empty', 'offline'])('reports an unknown claim after a lost reply followed by %s', async (mode) => {
  let calls = 0
  const result = poll(
    () => {
      if (++calls === 1 || mode === 'offline') throw Error('reply lost')
      return { feedback: [], replayed: calls > 2 }
    },
    mode === 'empty' ? '10s' : '5s',
  )
  const check = expect(result).rejects.toThrow(/feedback assignment is unknown/)
  await Promise.all([check, vi.advanceTimersByTimeAsync(10000)])
})

it('accepts a confirmed replay of an empty poll', async () => {
  let calls = 0
  const result = poll(() => {
    if (++calls === 1) throw Error('reply lost')
    return { feedback: [], replayed: true }
  })
  await vi.advanceTimersByTimeAsync(5000)
  expect((await result).exitCode).toBe(6)
})

it('keeps a new assignment visible but warns when the earlier claim cannot be confirmed', async () => {
  let calls = 0
  const pending = poll(() => {
    if (++calls === 1) throw Error('offline')
    return { feedback, replayed: false }
  })
  await vi.advanceTimersByTimeAsync(5000)
  expect((await pending).data).toMatchObject({ feedback })
  expect(context.warnings).toContainEqual(expect.stringContaining('feedback assignment is unknown'))
})
