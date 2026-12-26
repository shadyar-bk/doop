import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Context } from '../cli/doop/context.ts'
import { wait } from '../cli/doop/wait.ts'

const callJson = vi.hoisted(() => vi.fn())
vi.mock('../cli/doop/client.ts', () => ({ callJson }))

const comments = [{ id: 'c', from: 'Reviewer', text: 'Move it', at: 2 }]
const feedback = [{ from: 'Reviewer', text: 'Change it' }]

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'doop-wait-'))
  const mark = join(root, '.doop', 'comments-seen.json')
  const context = {
    canvasId: () => 'canvas',
    connection: { agentName: 'Agent' },
    flags: { timeout: '5s' },
    project: { root, config: { canvas: 'canvas' }, commentsSeenAt: 1 },
    warnings: [] as string[],
  } as Context
  onTestFinished(() => {
    vi.useRealTimers()
    callJson.mockReset()
    rmSync(root, { recursive: true, force: true })
  })
  vi.useFakeTimers({ now: 0 })
  const blockSave = () => mkdirSync(`${mark}.${process.pid}.tmp`, { recursive: true })
  return { context, mark, blockSave }
}

it.each([
  { blocked: false, offlineFirst: false },
  { blocked: true, offlineFirst: false },
  { blocked: true, offlineFirst: true },
])('delivers claimed feedback and comments with %o', async ({ blocked, offlineFirst }) => {
  const { context, mark, blockSave } = setup()
  if (blocked) blockSave()
  if (offlineFirst) callJson.mockResolvedValueOnce({ value: comments }).mockRejectedValueOnce(new Error('offline'))
  callJson.mockResolvedValueOnce({ value: comments }).mockResolvedValueOnce({ value: { feedback } })
  callJson.mockResolvedValueOnce({ value: comments }).mockResolvedValueOnce({ value: { feedback: [] } })

  const pending = wait(context)
  await vi.advanceTimersByTimeAsync(5000)
  const result = await pending
  expect(result.data).toEqual({ comments, feedback })
  expect(result.text).toContain('Change it')
  expect(result.text).toContain('Move it')
  expect(callJson).toHaveBeenCalledTimes(offlineFirst ? 4 : 2)
  if (blocked) expect(context.warnings).toEqual([expect.stringContaining('comments may repeat')])
  else {
    expect(context.warnings).toEqual([])
    expect(JSON.parse(readFileSync(mark, 'utf8'))).toEqual({ canvas: 'canvas', at: 2 })
  }
})

it('fails before claiming feedback if the initial comment mark cannot be saved', async () => {
  const { context, blockSave } = setup()
  delete context.project!.commentsSeenAt
  blockSave()
  callJson.mockResolvedValueOnce({ value: comments })
  await expect(wait(context)).rejects.toMatchObject({ code: 'EISDIR' })
  expect(callJson).toHaveBeenCalledTimes(1)
  expect(context.warnings).toEqual([])
})
