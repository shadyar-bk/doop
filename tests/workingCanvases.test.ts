import type express from 'express'
import { expect, it, vi } from 'vitest'
import * as access from '../server/access.ts'
import * as actions from '../server/actions.ts'
import { agentTouch, expireAgentPresence } from '../server/realtime/presence.ts'
import { mountCanvasRoutes } from '../server/routes/canvases.ts'

it('skips desktop access reads only while every room is empty', async () => {
  const post = vi.fn()
  mountCanvasRoutes({ post, get() {}, patch() {}, put() {}, delete() {} } as unknown as express.Express)
  const check = post.mock.calls.find(([path]) => path === '/api/desktop/working-canvases')!.at(-1)
  const visible = vi.spyOn(access, 'canvasesAllowing').mockResolvedValue(new Set(['mine']))
  vi.spyOn(actions, 'endAgentTasks').mockResolvedValue(undefined)
  const poll = async () => {
    const json = vi.fn()
    await check({ user: { id: 'me' }, body: { canvasIds: ['mine', 'private'] } }, { json })
    return json.mock.calls[0]![0]
  }

  expect(await poll()).toEqual([])
  expect(visible).not.toHaveBeenCalled()

  agentTouch('elsewhere', { name: 'Reading' })
  expect(await poll()).toEqual([])
  expect(visible).toHaveBeenCalledWith('me', ['mine', 'private'])

  // An agent joining while access is being read is visible on this poll.
  agentTouch('private', { name: 'Other' }, null, 'Editing')
  const pending = poll()
  agentTouch('mine', { name: 'Helper' }, null, 'Drawing')
  expect(await pending).toEqual(['mine'])

  expireAgentPresence(Date.now() + 30_000)
  expect(await poll()).toEqual(['mine'])
  expireAgentPresence(Date.now() + 61_000)
  visible.mockClear()
  expect(await poll()).toEqual([])
  expect(visible).not.toHaveBeenCalled()

  agentTouch('mine', { name: 'Helper' }, null, 'Back')
  expect(await poll()).toEqual(['mine'])
})
