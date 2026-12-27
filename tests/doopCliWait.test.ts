import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '../cli/doop/context.ts'
import { wait } from '../cli/doop/wait.ts'

const callJson = vi.hoisted(() => vi.fn())
vi.mock('../cli/doop/client.ts', () => ({ callJson }))

afterEach(() => {
  vi.useRealTimers()
  callJson.mockReset()
})

const feedback = [{ from: 'Reviewer', text: 'Change the title' }]

function startWait(timeout: string, arrivesAt = Infinity) {
  vi.useFakeTimers({ now: 0 })
  const polls: number[] = []
  callJson.mockImplementation(() => {
    polls.push(Date.now())
    return { value: { feedback: Date.now() >= arrivesAt ? feedback : [] } }
  })
  const result = wait({
    canvasId: () => 'canvas',
    connection: { agentName: 'Agent' },
    flags: { feedback: true, timeout },
  } as Context)
  return { polls, result }
}

it('checks for feedback even when the timeout is shorter than one interval', async () => {
  const { polls, result } = startWait('3s', 2000)
  await vi.advanceTimersByTimeAsync(3000)
  expect(polls).toEqual([0, 3000])
  expect(await result).toMatchObject({ data: { feedback } })
})

it('waits out the last partial interval before reporting a timeout', async () => {
  const { polls, result } = startWait('7s')
  await vi.advanceTimersByTimeAsync(7000)
  expect(polls).toEqual([0, 5000, 7000])
  expect(await result).toMatchObject({ exitCode: 6, data: { timedOut: true } })
})

it('keeps polling without a deadline for zero timeout', async () => {
  const { polls, result } = startWait('0', 9000)
  await vi.advanceTimersByTimeAsync(10000)
  expect(polls).toEqual([0, 5000, 10000])
  expect(await result).toMatchObject({ data: { feedback } })
})

it.each(['Other Claude', 'Other Codex'])(
  'keeps external requests out of ordinary notifications for %s',
  async (agentName) => {
    const note = { id: 'note', at: 1, from: 'Sam', text: 'Ordinary question' }
    callJson
      .mockReturnValueOnce({ value: [] })
      .mockReturnValueOnce({
        value: [
          note,
          { ...note, id: 'pending', text: '@MCP help' },
          { ...note, id: 'claimed', inbox: { state: 'claimed' } },
          { ...note, id: 'answer', authorKind: 'agent' },
        ],
      })
    const result = await wait({
      canvasId: () => 'canvas',
      connection: { agentName },
      flags: { comments: true },
    } as Context)
    expect(result.data).toMatchObject({ comments: [note] })
  },
)
