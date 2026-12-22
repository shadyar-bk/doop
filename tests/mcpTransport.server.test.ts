import { afterAll, beforeAll, expect, it } from 'vitest'
import packageJson from '../package.json' with { type: 'json' }
import { Client, sharedServer, type Server } from './harness.ts'

let server: Server
let secret: string
let profile: { id: string; name: string }

beforeAll(async () => {
  server = await sharedServer()
  const owner = await new Client(server).signUp('mcp-transport@test.dev', 'Transport')
  const { id, name } = await (await owner.get('/api/me')).json()
  profile = { id, name }
  secret = (await (await owner.post('/api/agent-keys', { name: 'transport' })).json()).secret
}, 70_000)

afterAll(() => server?.stop())

async function post(method: string, params: object, id?: number, version?: string) {
  const response = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${secret}`,
      ...(version && { 'MCP-Protocol-Version': version }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  expect(response.headers.get('mcp-session-id'), method).toBeNull()
  return response
}

async function request(method: string, params: object, id: number, version?: string) {
  const response = await post(method, params, id, version)
  expect(response.status, method).toBe(200)
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  expect(type, `${method} response media type`).toBe('application/json')
  const message = await response.json()
  expect(message).toMatchObject({ jsonrpc: '2.0', id, result: expect.any(Object) })
  expect(message).not.toHaveProperty('error')
  return message.result
}

async function listAndCall(listId: number, callId: number, version?: string) {
  const list = await request('tools/list', {}, listId, version)
  expect(list.tools).toContainEqual(expect.objectContaining({ name: 'get_profile' }))
  const result = await request('tools/call', { name: 'get_profile', arguments: {} }, callId, version)
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toEqual(profile)
  expect(result.content[0].type).toBe('text')
  expect(JSON.parse(result.content[0].text)).toEqual(profile)
}

it('returns plain JSON to independent CLI requests without initialization', async () => {
  // Each CLI invocation starts at ID 1 and calls response.json() even though it accepts SSE.
  await listAndCall(1, 1)
})

it('negotiates the release, acknowledges notifications without a body and stays stateless', async () => {
  const init = await request(
    'initialize',
    {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'transport-test', version: '1' },
    },
    10,
  )
  expect(init.protocolVersion).toBe('2025-11-25')
  expect(init.serverInfo).toMatchObject({ name: 'doop-canvas', version: packageJson.version })
  const ack = await post('notifications/initialized', {}, undefined, init.protocolVersion)
  expect(ack.status).toBe(202)
  expect((await ack.arrayBuffer()).byteLength).toBe(0)
  await listAndCall(11, 12, init.protocolVersion)
})
