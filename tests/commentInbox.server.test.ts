import { afterAll, beforeAll, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Client as Agent } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Client, startServer, type Server } from './harness.ts'
import type { Recipient } from '../shared/commentInbox.ts'

let server: Server, owner: Client, canvas: string, key: string, agent: Agent
const clients: Agent[] = []
async function connect(secret = key) {
  const a = new Agent({ name: 'shared', version: '1.0' })
  await a.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', server.base), {
      requestInit: { headers: { Authorization: 'Bearer ' + secret } },
    }),
  )
  clients.push(a)
  return a
}
beforeAll(async () => {
  server = await startServer({ RESIDENT_TASK_LIMIT: '0' })
  owner = await new Client(server).signUp('route@example.test', 'Owner')
  canvas = (await (await owner.post('/api/canvases', { name: 'Routing' })).json()).id
  key = (await (await owner.post('/api/agent-keys', { name: 'shared' })).json()).secret
  agent = await connect()
}, 70000)
afterAll(async () => {
  for (const c of clients) await c.close()
  await server?.stop()
})
async function call(handle: string, action: string, args: Record<string, unknown> = {}, client = agent) {
  const result = await client.callTool({
    name: 'comment_inbox',
    arguments: { canvas_id: canvas, handle, action, ...args },
  })
  const raw = (result.content as { text: string }[])[0]!.text
  if (result.isError) return { error: raw }
  return JSON.parse(raw)
}
async function pin(text = '@MCP shorten', extra = '') {
  const frame = await (
    await owner.post('/api/canvases/' + canvas + '/frames', {
      name: 'Card',
      width: 400,
      height: 300,
      html: '<p>Hello there</p><b>Other</b>' + extra,
    })
  ).json()
  const c = await (
    await owner.post('/api/frames/' + frame.id + '/comments', {
      selector: 'body > p:nth-of-type(1)',
      snippet: '<p>Hello there</p>',
      text,
    })
  ).json()
  expect(c.elementId).toBeTruthy()
  return { url: '/api/comments/' + c.id + '/inbox', comment_id: c.id, frame_id: frame.id, element_id: c.elementId }
}
async function choose(url: string, index = 0) {
  const { choices, version } = (await (await owner.post(url, {})).json()) as { choices: Recipient[]; version: string }
  const selected = choices[index]!
  const result = await owner.post(url, { version, recipient: selected.id })
  expect(result.status).toBe(200)
  return { generation: (await result.json()).inbox.generation, choices }
}
it('assigns one exact layer, fences concurrent claims, retries the answer once and keeps the pin open', async () => {
  const { url, comment_id, frame_id, element_id } = await pin()
  const a = randomUUID(),
    b = randomUUID(),
    other = await connect()
  const scope = { kind: 'Codex', label: 'Same', frame_id, element_id }
  expect(await call(a, 'register', scope)).toMatchObject({ registered: true })
  expect(await call(b, 'register', scope, other)).toMatchObject({ registered: true })
  const { generation, choices } = await choose(url)
  expect(choices).toHaveLength(2)
  expect(JSON.stringify(choices)).not.toContain(a)
  expect(await call(b, 'poll', {}, other)).toEqual([])
  const jobs = await call(a, 'poll')
  expect(jobs).toHaveLength(1)
  expect(jobs[0].text).toBeUndefined()
  const receipts = [randomUUID(), randomUUID()]
  const claims = await Promise.all(receipts.map((receipt) => call(a, 'claim', { comment_id, generation, receipt })))
  expect(claims.filter((x) => x.error)).toHaveLength(1)
  const attempt = { comment_id, generation, receipt: receipts[claims.findIndex((x) => !x.error)] }
  expect(await call(a, 'claim', attempt)).toMatchObject({ element_id })
  expect((await call(b, 'claim', attempt)).error).toBeTruthy()
  const edit = (old_str: string, new_str: string) => call(a, 'edit', { ...attempt, old_str, new_str })
  expect((await edit('Other', 'wrong')).error).toBeTruthy()
  expect((await edit(element_id, 'broken')).error).toBeTruthy()
  expect((await edit('Hello there', '</p><style>body{display:none}</style>')).error).toBeTruthy()
  expect(await edit('Hello there', 'Hi')).toMatchObject({ saved: true })
  expect((await edit('Hi', 'again')).error).toBeTruthy()
  const answer = () => call(a, 'answer', { ...attempt, reply: 'Please review.' })
  const result = await answer()
  expect(result).toMatchObject({ answered: true })
  expect(await answer()).toEqual(result)
  expect(await call(a, 'poll')).toEqual([])
  await server.settleWrites()
  const rows = await server.sql(`select inbox->>'state' as state,resolved_at from comments where id='${comment_id}'`)
  expect(rows).toEqual([{ state: 'answered', resolved_at: null }])
  expect(await server.sql(`select id from comments where parent_id='${comment_id}'`)).toHaveLength(1)
})
it('filters 100 independent chats over one endpoint by label and layer without broadcasting', async () => {
  const { url, comment_id, frame_id, element_id } = await pin()
  const chats = await Promise.all(
    Array.from({ length: 100 }, async (_, i) => {
      const client = await connect(),
        handle = randomUUID()
      const kind = i % 2 ? 'Codex' : 'Claude'
      const result = await call(handle, 'register', { kind, label: 'Chat ' + i, frame_id, element_id }, client)
      expect(result).toMatchObject({ registered: true })
      return { handle, client }
    }),
  )
  const { choices } = await choose(url, 37)
  expect(choices).toHaveLength(100)
  for (const kind of ['Codex', 'Claude']) {
    const reply = await (
      await owner.post('/api/comments/' + comment_id + '/replies', { text: '@' + kind + ' next' })
    ).json()
    const preview = await (await owner.post('/api/comments/' + reply.id + '/inbox', {})).json()
    expect(preview.choices).toHaveLength(50)
    expect(preview.choices.every((r: Recipient) => r.kind === kind)).toBe(true)
  }
  const polls = await Promise.all(chats.map(({ handle, client }) => call(handle, 'poll', {}, client)))
  expect(polls.flat()).toHaveLength(1)
  expect(polls[Number(choices[37]!.label.split(' ')[1])][0].comment_id).toBe(comment_id)
}, 60000)
async function claimPin(extra = '') {
  const pinInfo = await pin('@Codex change', extra)
  const { url, comment_id, frame_id, element_id } = pinInfo
  const handle = randomUUID(),
    scope = { kind: 'Codex', label: 'Card', frame_id, element_id }
  expect(await call(handle, 'register', scope)).toMatchObject({ registered: true })
  const { generation } = await choose(url)
  const attempt = { generation, comment_id, receipt: randomUUID() }
  expect(await call(handle, 'claim', attempt)).toMatchObject({ element_id })
  return { ...pinInfo, handle, scope, attempt }
}
it.each(['resolved', 'edited', 'moved', 'unassigned', 'reassigned'])('refuses stale writes when %s', async (event) => {
  const { handle, attempt, url, frame_id, scope } = await claimPin()
  const path = '/api/comments/' + attempt.comment_id
  if (event === 'resolved') expect((await owner.post(path + '/resolve', {})).status).toBe(200)
  if (event === 'edited') expect((await owner.patch(path, { text: '@Codex different' })).status).toBe(200)
  if (event === 'moved')
    expect((await owner.patch(path + '/anchor', { frameId: frame_id, selector: 'body', x: 10, y: 4 })).status).toBe(200)
  if (event === 'unassigned') {
    const { version } = await (await owner.post(url, {})).json()
    expect((await owner.post(url, { recipient: null, version })).status).toBe(200)
  }
  if (event === 'reassigned') {
    await call(randomUUID(), 'register', scope)
    await choose(url, 1)
  }
  expect((await call(handle, 'answer', { ...attempt, reply: 'stale' })).error).toBeTruthy()
  expect((await call(handle, 'edit', { ...attempt, old_str: 'Hello there', new_str: 'stale' })).error).toBeTruthy()
  expect(await call(handle, 'poll')).toEqual([])
})
it('blocks stale previews and scope changes, permits exact recovery, isolates canvases', async () => {
  const { handle, url, scope, attempt } = await claimPin()
  const { version, choices } = await (await owner.post(url, {})).json()
  await call(handle, 'close')
  await call(randomUUID(), 'register', scope)
  expect((await owner.post(url, { recipient: choices[0].id, version })).status).toBe(409)
  await call(handle, 'register', { ...scope, element_id: undefined })
  expect(await call(handle, 'poll')).toEqual([])
  expect((await call(handle, 'claim', attempt)).error).toBeTruthy()
  await call(handle, 'close')
  await call(handle, 'register', scope)
  expect(await call(handle, 'claim', attempt)).toMatchObject({ element_id: scope.element_id })
  const canvas_id = (await (await owner.post('/api/canvases', { name: 'Other' })).json()).id
  expect((await call(handle, 'poll', { canvas_id })).error).toBeTruthy()
  await call(handle, 'register', { canvas_id, kind: 'Codex', label: 'Other' })
  expect(await call(handle, 'poll', { canvas_id })).toEqual([])
  expect((await call(handle, 'claim', { ...attempt, canvas_id })).error).toBeTruthy()
})
it('checks a separate editor, an unrelated account, and revoked access on every action', async () => {
  const visitor = await new Client(server).signUp('visitor@example.test', 'Visitor')
  const other = await connect((await (await visitor.post('/api/agent-keys', { name: 'visitor' })).json()).secret)
  const { url, comment_id, frame_id, element_id } = await pin()
  const handle = randomUUID(),
    scope = { kind: 'Claude', label: 'Visitor', frame_id, element_id }
  const run = (action: string, args = {}) => call(handle, action, args, other)
  const grant = async (linkAccess: string) =>
    expect((await owner.patch('/api/canvases/' + canvas, { linkAccess })).status).toBe(200)
  await grant('none')
  expect((await run('register', scope)).error).toBeTruthy()
  await grant('view')
  expect((await run('register', scope)).error).toBeTruthy()
  await grant('edit')
  expect(await run('register', scope)).toMatchObject({ registered: true })
  expect((await visitor.post(url, {})).status).toBe(404)
  expect((await (await owner.post(url, {})).json()).choices).toEqual([])
  const reply = await (
    await visitor.post('/api/comments/' + comment_id + '/replies', { text: '@Claude shorten' })
  ).json()
  const path = '/api/comments/' + reply.id + '/inbox'
  const { choices, version } = await (await visitor.post(path, {})).json()
  const { inbox } = await (await visitor.post(path, { version, recipient: choices[0].id })).json()
  const attempt = { comment_id: reply.id, generation: inbox.generation, receipt: randomUUID() }
  expect(await run('claim', attempt)).toMatchObject({ element_id })
  await grant('view')
  expect((await visitor.post(path, {})).status).toBe(403)
  for (const action of ['poll', 'claim', 'edit', 'answer'])
    expect((await run(action, { ...attempt, old_str: 'Hello there', new_str: 'Hi', reply: 'Done' })).error).toBeTruthy()
  await grant('none')
})
it('blocks mixed resident destinations before charging', async () => {
  const { comment_id } = await pin()
  for (const text of ['@MCP @Doop', '@Codex @Claude @Doop x', '@MCP: @Doop', '@Claude, @Doop'])
    expect((await owner.post('/api/comments/' + comment_id + '/replies', { text })).status).toBe(400)
})
it('preserves a component beside the exact pin on a large frame', async () => {
  expect(
    (await owner.post('/api/canvases/' + canvas + '/components', { name: 'Badge', html: '<span>badge one</span>' })).ok,
  ).toBe(true)
  const { handle, attempt, frame_id } = await claimPin(
    '<doop-use component="Badge"></doop-use><div>' + 'z'.repeat(90000) + '</div>',
  )
  const writes = await Promise.all(
    ['first', 'second'].map((new_str) => call(handle, 'edit', { ...attempt, old_str: 'Hello there', new_str })),
  )
  expect(writes.filter((w) => w.saved)).toHaveLength(1)
  const frame = (await (await owner.get('/api/canvases/' + canvas)).json()).frames.find(
    (f: { id: string }) => f.id === frame_id,
  )
  expect(frame.html).toMatch(/first|second/)
  expect(frame.html).toMatch(/badge one|doop-use/)
})
it('requires a unique changed literal on whole frames and keeps child scopes out', async () => {
  const { frame_id, element_id, url } = await pin('@MCP change', '<b>Other</b>')
  const h = randomUUID(),
    child = randomUUID()
  const details = { kind: 'Codex', label: 'Card', frame_id }
  await call(h, 'register', details)
  await call(child, 'register', { ...details, element_id })
  const preview = await (await owner.post(url, {})).json()
  expect(preview.choices).toHaveLength(1)
  expect(preview.choices[0].element).toBe(element_id)
  const c = await (
    await owner.post('/api/frames/' + frame_id + '/comments', {
      selector: 'body',
      snippet: '',
      text: '@MCP change',
      x: 1,
      y: 1,
    })
  ).json()
  const { generation, choices } = await choose('/api/comments/' + c.id + '/inbox')
  expect(choices).toHaveLength(1)
  expect(choices[0]?.element).toBeUndefined()
  const attempt = { comment_id: c.id, generation, receipt: randomUUID() }
  expect(await call(h, 'claim', attempt)).toMatchObject({ frame_id })
  const edit = (old_str: string, new_str: string) => call(h, 'edit', { ...attempt, old_str, new_str })
  for (const old of ['', 'absent', 'Other', 'Hello there']) expect((await edit(old, 'Hello there')).error).toBeTruthy()
  expect(await edit('Hello there', 'Changed')).toMatchObject({ saved: true })
})
it('recovers a claimed reply beyond the recent window after restart without replaying a saved edit', async () => {
  const { frame_id, element_id, comment_id: root } = await pin('Root')
  const comment_id = (await (await owner.post('/api/comments/' + root + '/replies', { text: '@MCP change' })).json()).id
  const url = '/api/comments/' + comment_id + '/inbox'
  const handle = randomUUID(),
    scope = { kind: 'MCP', label: 'Portable', frame_id, element_id }
  await call(handle, 'register', scope)
  const { generation } = await choose(url)
  const attempt = { comment_id, generation, receipt: randomUUID() }
  expect(await call(handle, 'claim', attempt)).toMatchObject({ parent_id: root })
  expect(await call(handle, 'edit', { ...attempt, old_str: 'Hello there', new_str: 'Hello there once' })).toMatchObject(
    { saved: true },
  )
  for (let i = 0; i < 101; i++) {
    const res = await owner.post('/api/comments/' + root + '/replies', { text: 'later ' + i })
    expect(res.ok).toBe(true)
  }
  expect(await call(handle, 'poll')).toHaveLength(1)
  await server.settleWrites()
  for (const client of clients.splice(0)) await client.close()
  const { dataDir } = server
  await server.stop({ keepData: true })
  server = await startServer({ RESIDENT_TASK_LIMIT: '0' }, dataDir)
  const cookies = owner.cookies
  owner = new Client(server)
  owner.cookies = cookies
  agent = await connect()
  expect((await call(handle, 'poll')).error).toBeTruthy()
  await call(handle, 'register', { ...scope, element_id: undefined })
  expect(await call(handle, 'poll')).toEqual([])
  await call(handle, 'close')
  await call(handle, 'register', scope)
  expect(await call(handle, 'poll')).toMatchObject([{ comment_id, state: 'claimed' }])
  expect(await call(handle, 'claim', attempt)).toMatchObject({ parent_id: root })
  expect(
    (await call(handle, 'edit', { ...attempt, old_str: 'Hello there', new_str: 'Hello there twice' })).error,
  ).toBeTruthy()
  expect(await call(handle, 'answer', { ...attempt, reply: 'Ready for review.' })).toMatchObject({ answered: true })
}, 60000)

it('expires registrations without changing the selected recipient, and ranks parents before broad scopes', async () => {
  const { register, candidates, renew } = await import('../server/commentInbox.ts')
  const now = Date.now() - 600_000
  const c = {
    id: 'pin',
    canvasId: 'local',
    frameId: 'card',
    elementId: 'target',
    fromUserId: 'me',
    from: 'User',
    authorKind: 'user' as const,
    text: '@MCP help',
    at: 0,
    snippet: '',
  }
  const scope = { kind: 'MCP' as const, label: 'Test', frame: 'card' }
  const put = (handle: string, element?: string) => register('me', 'local', handle, { ...scope, element }, now)!
  const broad = put('frame'),
    parent = put('parent', 'parent')
  put('sibling', 'others')
  const path = ['target', 'parent', 'higher']
  expect(candidates(c, 'me', path, now).map((r) => r.id)).toEqual([parent.id])
  const exact = put('exact', 'target')
  expect(candidates(c, 'me', path, now).map((r) => r.id)).toEqual([exact.id])
  expect(candidates(c, 'me', undefined, now)).toEqual([])
  expect(candidates({ ...c, elementId: undefined }, 'me', undefined, now).map((r) => r.id)).toEqual([broad.id])
  expect(candidates(c, 'me', path, now + 300_000)).toEqual([])
  expect(renew(exact.id)).toBeUndefined()
  expect(register('me', 'local', 'exact', { ...scope, element: 'target' })?.id).toBe(exact.id)
  expect(candidates({ ...c, authorKind: 'agent' }, 'me', path)).toEqual([])
  renew(exact.id, true)
})
it('same-name person', async () => {
  const person = await new Client(server).signUp('codex@example.test', 'Codex')
  const id = (await (await person.post('/api/canvases', { name: 'Personal' })).json()).id
  await person.patch('/api/canvases/' + id, { linkAccess: 'edit' })
  const people = await (await owner.get('/api/canvases/' + id + '/people')).json()
  const user = (people.people ?? people).find((p: { name: string }) => p.name === 'Codex')
  const f = await (await owner.post('/api/canvases/' + id + '/frames', { name: 'X', html: '<p>Hi</p>' })).json()
  const h = randomUUID()
  await call(h, 'register', { canvas_id: id, kind: 'Codex', label: 'machine' })
  for (const mentions of [[user.id], ['agent:Codex']]) {
    const c = await (
      await owner.post('/api/frames/' + f.id + '/comments', {
        text: '@Codex check',
        selector: 'body',
        x: 10,
        y: 20,
        mentions,
      })
    ).json()
    const preview = await (await owner.post('/api/comments/' + c.id + '/inbox', {})).json()
    expect(preview.choices).toHaveLength(mentions[0] === user.id ? 0 : 1)
  }
})
it('unrelated disconnect preserves intact choice', async () => {
  const { url, frame_id, element_id } = await pin()
  const a = randomUUID(),
    b = randomUUID()
  for (const handle of [a, b])
    await call(handle, 'register', { kind: 'Claude', label: 'Identical', frame_id, element_id })
  const { version, choices } = await (await owner.post(url, {})).json()
  await call(b, 'close')
  const old = await owner.post(url, { version, recipient: choices[0].id })
  expect(old.status).toBe(200)
  expect(await call(a, 'poll')).toHaveLength(1)
})
it('keeps unassigned requests and answers through history rollover', async () => {
  const { url, comment_id } = await pin()
  const claimed = await claimPin()
  const reply = await call(claimed.handle, 'answer', { ...claimed.attempt, reply: 'Review me' })
  for (let i = 0; i < 101; i++)
    expect((await owner.post('/api/comments/' + comment_id + '/replies', { text: 'later ' + i })).ok).toBe(true)
  await server.settleWrites()
  await server.dropIdle(canvas)
  expect((await owner.post(url, {})).status).toBe(200)
  expect((await owner.post('/api/comments/' + reply.reply_id + '/replies', { text: 'Thanks' })).ok).toBe(true)
})
it('refuses a lost element, its replies and deleted frames', async () => {
  const { frame_id, handle, scope } = await claimPin()
  const h = randomUUID()
  await call(h, 'register', { ...scope, element_id: undefined })
  const c = await (
    await owner.post('/api/frames/' + frame_id + '/comments', {
      selector: 'body > button:nth-of-type(12)',
      snippet: '<button>Lost</button>',
      text: '@MCP change',
      x: 4,
      y: 8,
    })
  ).json()
  const reply = await (await owner.post('/api/comments/' + c.id + '/replies', { text: '@MCP also' })).json()
  for (const pin of [c, reply]) {
    expect(pin.routing.lost).toBe(true)
    expect((await (await owner.post('/api/comments/' + pin.id + '/inbox', {})).json()).choices).toEqual([])
  }
  expect((await owner.delete('/api/frames/' + frame_id)).ok).toBe(true)
  expect(await call(handle, 'poll')).toEqual([])
})
it('refuses competing destinations in either order on both transports', async () => {
  const { comment_id } = await pin()
  for (const text of ['@Doop @Codex change', '@Codex @MCP change', 'Please @Claude and @Doop change']) {
    expect((await owner.post('/api/comments/' + comment_id + '/replies', { text })).status).toBe(400)
    const result = await agent.callTool({
      name: 'reply_to_comment',
      arguments: { canvas_id: canvas, comment_id, agent_name: 'Codex', text },
    })
    expect(JSON.stringify(result.content)).toContain('Choose one agent')
  }
  expect((await owner.post('/api/comments/' + comment_id + '/replies', { text: '@Doop alone' })).status).toBe(403)
})

it.each(["text <> 'reject me'", "(inbox->>'state') is distinct from 'answered'"])(
  'rolls back both rows when %s fails',
  async (constraint) => {
    const { attempt, handle, comment_id } = await claimPin()
    const answer = (reply = 'reject me') => call(handle, 'answer', { ...attempt, reply })
    await server.settleWrites()
    await server.sql('alter table comments add constraint fail_answer check (' + constraint + ') not valid')
    const rows = () =>
      server.sql(
        `select text,inbox->>'state' as state from comments where id='${comment_id}' or parent_id='${comment_id}'`,
      )
    try {
      expect((await answer()).error).toBeTruthy()
      expect(await rows()).toEqual([{ text: '@Codex change', state: 'claimed' }])
    } finally {
      await server.sql('alter table comments drop constraint fail_answer')
    }
    const result = await answer()
    expect(result.answered).toBe(true)
    await server.settleWrites()
    await server.dropIdle(canvas)
    expect(await answer()).toEqual(result)
    expect((await answer('Correction')).error).toBeTruthy()
    expect(await rows()).toHaveLength(2)
  },
)

it('shows saved changes across handoff and refuses replaying the same append', async () => {
  const { handle, attempt, scope, url, comment_id } = await claimPin()
  const patch = { old_str: 'Hello there', new_str: 'Hello there once' }
  expect(await call(handle, 'edit', { ...attempt, ...patch })).toMatchObject({ saved: true })
  await call(handle, 'close')
  await server.settleWrites()
  await server.dropIdle(canvas)
  const next = randomUUID()
  await call(next, 'register', scope)
  const { generation } = await choose(url)
  const retry = { generation, receipt: randomUUID(), comment_id }
  expect(await call(next, 'claim', retry)).toMatchObject({ applied_revision: expect.any(Number) })
  expect((await call(next, 'edit', { ...retry, ...patch })).error).toBeTruthy()
  expect(await call(next, 'edit', { ...retry, old_str: patch.new_str, new_str: 'Changed deliberately' })).toMatchObject(
    { saved: true },
  )
})

it('orders concurrent answers and ordinary replies identically before and after eviction', async () => {
  const first = await claimPin(),
    second = await claimPin()
  const answers = await Promise.all(
    [first, second]
      .map(async ({ handle, attempt }, index) => {
        const result = await call(handle, 'answer', { ...attempt, reply: 'Concurrent ' + index })
        expect(result.answered).toBe(true)
        return result.reply_id
      })
      .concat([
        owner
          .post('/api/comments/' + first.comment_id + '/replies', { text: 'Ordinary reply' })
          .then(async (res) => (await res.json()).id),
      ]),
  )
  const read = async () => {
    const result = await agent.callTool({ name: 'get_comments', arguments: { canvas_id: canvas } })
    const rows = JSON.parse((result.content as { text: string }[])[0]!.text) as { id: string; at: number }[]
    return rows.filter((c) => answers.includes(c.id)).map((c) => c.at)
  }
  const live = await read()
  expect(new Set(live).size).toBe(3)
  expect(live).toEqual([...live].sort((a, b) => b - a))
  await server.settleWrites()
  await server.dropIdle(canvas)
  expect(await read()).toEqual(live)
})

it('documents explicit pickup and review in the guide served to the client', async () => {
  const result = await agent.callTool({ name: 'get_guide', arguments: { topic: 'comments-and-agents' } })
  expect(result.isError).not.toBe(true)
  const guide = JSON.stringify(result.content)
  for (const word of ['comment_inbox', 'receipt', 'applied_revision', 'five minutes', 'approval'])
    expect(guide).toContain(word)
})
