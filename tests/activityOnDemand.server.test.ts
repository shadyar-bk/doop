import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Client, startServer, type Server } from './harness'
import { until } from './support/until'

/*
 * Activity lines are not kept in memory: each goes to the table and to the room as it happens,
 * and the Activity tab and Home's feed read them back from the table.
 */

interface Line {
  message: string
  at: number
}

describe('activity, read from the table when shown', () => {
  let server: Server
  let owner: Client
  let stranger: Client
  let canvasId: string

  beforeAll(async () => {
    const first = await startServer()
    owner = await new Client(first).signUp('owner@activity.test', 'Owner')
    stranger = await new Client(first).signUp('stranger@activity.test', 'Stranger')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Feed' })).json()) as { id: string }).id
    for (const name of ['First', 'Second'])
      await owner.post(`/api/canvases/${canvasId}/frames`, { name, html: '<!doctype html><html><body></body></html>' })
    /* a restart: the lines are in the table alone, and no canvas is in memory */
    await first.stop({ keepData: true })
    server = await startServer({}, first.dataDir)
    owner = new Client(server)
    stranger = new Client(server)
    for (const [client, email] of [
      [owner, 'owner@activity.test'],
      [stranger, 'stranger@activity.test'],
    ] as const)
      expect((await client.post('/api/auth/sign-in/email', { email, password: 'password12345' })).status).toBe(200)
  }, 120_000)

  afterAll(() => server?.stop())

  it('lists a canvas’s lines newest first, to those who can see it', async () => {
    const lines = (await (await owner.get(`/api/canvases/${canvasId}/activity`)).json()) as Line[]
    expect(lines.map((line) => line.message).slice(0, 2)).toEqual([
      expect.stringContaining('Second'),
      expect.stringContaining('First'),
    ])
    expect(lines[0]!.at).toBeGreaterThanOrEqual(lines[1]!.at)
    expect((await stranger.get(`/api/canvases/${canvasId}/activity`)).status).toBe(403)
    /* read without loading the canvas's frames */
    const store = (await (await fetch(`${server.base}/healthz/store`)).json()) as { loaded: number }
    expect(store.loaded).toBe(0)
  })

  it('feeds Home from the canvases the person can see', async () => {
    const home = (await (await owner.get('/api/home/activity')).json()) as (Line & { canvasName: string })[]
    expect(home[0]).toMatchObject({ canvasId, canvasName: 'Feed', message: expect.stringContaining('Second') })
    expect(await (await stranger.get('/api/home/activity')).json()).toEqual([])
  })

  it('keeps link visitors out of Home and drops a guest’s lines when their invite ends', async () => {
    expect((await fetch(`${server.base}/api/home/activity`)).status).toBe(401)
    const guest = await new Client(server).signUp('guest@activity.test', 'Guest')
    const { id } = await (await guest.get('/api/me')).json()
    const path = `/api/canvases/${canvasId}`
    expect((await owner.patch(path, { linkAccess: 'view' })).status).toBe(200)
    expect((await guest.get(`${path}/activity`)).status).toBe(200)
    const home = async () => (await guest.get('/api/home/activity')).json()
    expect(await home()).toEqual([])
    expect((await owner.post(`${path}/members`, { email: 'guest@activity.test', role: 'view' })).status).toBe(200)
    expect(await home()).toContainEqual(expect.objectContaining({ canvasId, canvasName: 'Feed' }))
    expect((await guest.patch(path, { name: 'Changed' })).status).toBe(403)
    expect((await owner.delete(`${path}/members/${id}`)).status).toBe(200)
    expect(await home()).toEqual([])
    expect((await owner.patch(path, { linkAccess: 'none' })).status).toBe(200)
  })

  it('takes the latest 14 visible lines, even when one canvas has several and a private folder has newer ones', async () => {
    const member = await new Client(server).signUp('member@activity.test', 'Member')
    const { id } = await (await member.get('/api/me')).json()
    const { id: ownerId } = await (await owner.get('/api/me')).json()
    const { id: workspace } = await (await owner.post('/api/workspaces', { name: 'Studio' })).json()
    const ws = `/api/workspaces/${workspace}`
    expect((await owner.post(`${ws}/members`, { email: 'member@activity.test' })).status).toBe(200)
    const { id: folder } = await (await owner.post(`${ws}/folders`, { name: 'Private' })).json()
    expect((await owner.patch(`${ws}/folders/${folder}`, { access: 'none' })).status).toBe(200)
    /* The member made the private canvas, which gives them no access in a restricted folder.
       Canvas update order is the reverse of activity order. The last canvas is silent. */
    await server.sql(`insert into canvases (id, name, owner_id, workspace_id, folder_id, created_at, updated_at)
      select 'team-' || n, 'Team ' || n, case when n = 17 then '${id}' else '${ownerId}' end, '${workspace}',
        case when n = 17 then '${folder}' end, 1, 20 - n from generate_series(1, 18) n`)
    await server.sql(`insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, at)
      select 'event-' || n, 'team-' || least(n, 17), 'Owner', 'user', '#fff', 'Edit', n * 10
      from generate_series(1, 35) n`)
    await server.sql(`insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, at)
      values ('extra', 'team-16', 'Owner', 'user', '#fff', 'Extra', 155)`)
    const home = async () =>
      (await (await member.get('/api/home/activity')).json()) as (Line & { canvasName: string })[]
    const lines = await home()
    expect(lines.map((item) => item.at)).toEqual([160, 155, 150, 140, 130, 120, 110, 100, 90, 80, 70, 60, 50, 40])
    expect(lines[1]).toMatchObject({ canvasName: 'Team 16', message: 'Extra' })
    const grant = (role: 'view' | null) =>
      owner.put(`${ws}/folders/${folder}/grants`, { principalType: 'user', principalId: id, role })
    expect((await grant('view')).status).toBe(200)
    expect((await home())[0]).toMatchObject({ canvasName: 'Team 17', at: 350 })
    expect((await grant(null)).status).toBe(200)
    expect(await home()).toEqual(lines)
    expect((await owner.delete(`${ws}/members/${id}`)).status).toBe(200)
    expect(await home()).toEqual([])
  })

  it('breaks timestamp ties consistently across canvases and within a single busy canvas', async () => {
    const viewer = await new Client(server).signUp('ties@activity.test', 'Ties')
    const { id } = await (await viewer.get('/api/me')).json()
    const ids = async () => {
      const items = (await (await viewer.get('/api/home/activity')).json()) as { id: string }[]
      return items.map((item) => item.id)
    }
    /* Reverse insertion order and event ids so that only the canvas id decides which canvases win. */
    await server.sql(`insert into canvases (id, name, owner_id, created_at, updated_at)
      select 'tie-' || n, 'Tie', '${id}', 1, n from generate_series(29, 10, -1) n`)
    await server.sql(`insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, at)
      select 'same-' || (39 - n), 'tie-' || n, 'Ties', 'user', '#fff', 'Edit', 1
      from generate_series(29, 10, -1) n`)
    expect(await ids()).toEqual(Array.from({ length: 14 }, (_, i) => 'same-' + (29 - i)))
    await server.sql(`insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, at)
      select 'busy-' || n, 'tie-29', 'Ties', 'user', '#fff', 'Edit', 2 from generate_series(29, 10, -1) n`)
    const expected = Array.from({ length: 14 }, (_, i) => 'busy-' + (10 + i))
    expect(await ids()).toEqual(expected)
    await server.sql(`update canvases set owner_id = null where owner_id = '${id}' and id <> 'tie-29'`)
    expect(await ids()).toEqual(expected)
  })

  it('sends the room no lines on join, and each new one as it happens', async () => {
    const messages: { type: string; activity?: unknown[]; item?: Line }[] = []
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'feed', name: 'o', kind: 'user' })))
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as (typeof messages)[number]))
    ws.on('error', () => {})
    const init = await until(() => messages.find((message) => message.type === 'init'))
    expect(init.activity).toEqual([])
    await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Third', html: '<!doctype html><html></html>' })
    const heard = await until(() => messages.find((message) => message.type === 'activity'))
    expect(heard.item!.message).toContain('Third')
    ws.close()
  })
})
