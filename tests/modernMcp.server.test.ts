import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, sharedServer, type Server } from './harness.ts'

let server: Server
let secret: string
let profile: { id: string; name: string }
const version = '2026-07-28'

beforeAll(async () => {
  server = await sharedServer()
  const owner = await new Client(server).signUp('modern-mcp@test.dev', 'Modern')
  const { id, name } = await (await owner.get('/api/me')).json()
  profile = { id, name }
  secret = (await (await owner.post('/api/agent-keys', { name: 'modern' })).json()).secret
}, 70000)
afterAll(() => server?.stop())

function post(
  method: string,
  params: Record<string, unknown> = {},
  revision = version,
  header = revision,
  client?: unknown,
) {
  return fetch(server.base + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + secret,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': header,
      'Mcp-Method': method,
      ...(typeof params.name === 'string' && { 'Mcp-Name': params.name }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'fresh',
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': revision,
          'io.modelcontextprotocol/clientCapabilities': {},
          ...(client !== undefined && { 'io.modelcontextprotocol/clientInfo': { name: client, version: '1' } }),
        },
      },
    }),
  })
}

async function request(method: string, params?: Record<string, unknown>) {
  const response = await post(method, params)
  expect(response.status, method).toBe(200)
  const message = await response.json()
  expect(message.error).toBeUndefined()
  expect(message).toMatchObject({ jsonrpc: '2.0', id: 'fresh', result: { resultType: 'complete' } })
  return message.result
}

it('accepts a direct call without discovery or initialization', async () => {
  const result = await request('tools/call', { name: 'get_profile', arguments: {} })
  expect(result.structuredContent).toEqual(profile)
  expect(JSON.parse(result.content[0].text)).toEqual(profile)
})

it('lists tools without initialization', async () => {
  const result = await request('tools/list')
  expect(result).toMatchObject({ ttlMs: 0, cacheScope: 'private' })
  expect(result.tools).toContainEqual(expect.objectContaining({ name: 'get_profile' }))
})

it('discovers the modern revision and registered capabilities', async () => {
  expect(await request('server/discover')).toMatchObject({
    supportedVersions: [version],
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
    ttlMs: 0,
    cacheScope: 'private',
  })
})

it.each([
  ['2099-01-01', '2099-01-01', -32022],
  [version, '2025-11-25', -32020],
] as const)('rejects revision %s with header %s before dispatch', async (revision, header, code) => {
  const response = await post('tools/list', {}, revision, header)
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ id: 'fresh', error: { code } })
})

it('scopes preview metadata to the client on the current request', async () => {
  for (const client of ['ChatGPT', undefined, '  ChatGPT  ', '   ']) {
    const response = await post('tools/list', {}, version, version, client)
    const { result } = await response.json()
    const tool = result.tools.find(({ name }: { name: string }) => name === 'get_frame_screenshot')
    expect(tool).toBeDefined()
    expect(Boolean(tool._meta?.['openai/outputTemplate'])).toBe(Boolean(client?.trim()))
  }
})

it('rejects a non-string client name as malformed metadata', async () => {
  const response = await post('tools/list', {}, version, version, 42)
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ id: 'fresh', error: { code: -32602 } })
})

it('refuses subscriptions without opening a stream', async () => {
  const response = await post('subscriptions/listen', {
    notifications: { toolsListChanged: true, resourcesListChanged: true },
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(await response.json()).toMatchObject({
    id: 'fresh',
    error: { code: -32603, message: 'Subscription limit reached' },
  })
})

it('keeps the warm list behind authentication and scopes canvas reads to the caller', async () => {
  const other = await new Client(server).signUp('modern-other@test.dev', 'Other')
  const canvas = await (await other.post('/api/canvases', { name: 'Private draft' })).json()
  const denied = await request('tools/call', { name: 'get_canvas', arguments: { canvas_id: canvas.id } })
  expect(denied.isError).toBe(true)
  expect(JSON.stringify(denied)).not.toContain('Private draft')
  const first = await request('tools/list')
  expect(await request('tools/list')).toEqual(first)
  const original = secret
  try {
    const key = await (await other.post('/api/agent-keys', { name: 'other' })).json()
    secret = key.secret
    const allowed = await request('tools/call', { name: 'get_canvas', arguments: { canvas_id: canvas.id } })
    expect(allowed.content[0].text).toContain('Private draft')
    expect(await request('tools/list')).toEqual(first)
    await other.delete('/api/agent-keys/' + key.id)
    expect((await post('tools/list')).status).toBe(401)
  } finally {
    secret = original
  }
})

it('loads the guide and creates and reads a frame without a handshake', async () => {
  const call = (name: string, args: object) => request('tools/call', { name, arguments: args })
  expect((await call('get_guide', { topic: 'doop-instructions' })).content[0].text).toContain('get_canvas')
  const canvas = JSON.parse((await call('create_canvas', { name: 'Checkout' })).content[0].text)
  const created = await call('create_frame', {
    canvas_id: canvas.id,
    name: 'Summary',
    html: '<!doctype html><html><head></head><body><h1>Order</h1></body></html>',
    agent_name: 'Tester',
  })
  const { frame } = JSON.parse(created.content[0].text)
  const read = await call('get_frame', { frame_id: frame.id })
  expect(JSON.parse(read.content[0].text).html).toContain('Order')
})
