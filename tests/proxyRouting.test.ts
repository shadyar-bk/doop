import { it, expect, vi } from 'vitest'
import { startProxy } from '../scripts/agent-eval/proxy.ts'
it('forwards MCP routing metadata without forwarding unrelated headers', async () => {
  const send = globalThis.fetch
  const proxy = await startProxy('http://fixture.invalid', 'unused')
  const headers = { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'get_profile', 'Mcp-Protocol-Version': '2026-07-28' }
  let forwarded: Headers | undefined
  vi.stubGlobal('fetch', async (_url: string, req: RequestInit) => {
    forwarded = new Headers(req.headers)
    return Response.json({ id: 1, result: {} })
  })
  try {
    const res = await send(proxy.url('local') + '/mcp', {
      method: 'POST',
      headers: { ...headers, 'X-Other': 'private' },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'get_profile' } }),
    })
    expect(res.status).toBe(200)
    for (const [key, value] of Object.entries(headers)) expect(forwarded?.get(key)).toBe(value)
    expect(forwarded?.has('X-Other')).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    await proxy.close()
  }
})
