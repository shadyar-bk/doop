import { it, expect, vi, afterEach } from 'vitest'
import { connectPeer } from '../cli/doop/mcpPeer.ts'
afterEach(() => vi.unstubAllGlobals())
it.each(['read', 'write', 'persistent', 'sessionless'])('bounds session renewal for %s', async (mode) => {
  let init = 0
  const calls: (string | null)[] = []
  vi.stubGlobal('fetch', async (_url: string, req: RequestInit) => {
    const { method, id } = JSON.parse(String(req.body))
    const session = new Headers(req.headers).get('mcp-session-id')
    if (method === 'initialize') {
      expect(session).toBeNull()
      init++
      return Response.json(
        { id, result: { protocolVersion: '2025-06-18' } },
        { headers: mode === 'sessionless' ? {} : { 'Mcp-Session-Id': 's' + init } },
      )
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    calls.push(session)
    if (mode === 'persistent' || calls.length === 1) return new Response(null, { status: 404 })
    return Response.json({ id, result: { content: [{ type: 'text', text: 'ok' }] } })
  })
  const peer = await connectPeer(
    'https://fixture.invalid',
    'fixture',
    undefined,
    mode === 'write' ? undefined : { readOnly: true },
  )
  try {
    const call = peer.call('tool', {})
    if (mode === 'read') expect(await call).toEqual(['ok'])
    else await expect(call).rejects.toThrow(/404/)
    if (mode === 'write') await expect(peer.call('other', {})).rejects.toThrow(/404/)
    expect(calls).toEqual(mode === 'sessionless' ? [null] : mode === 'write' ? ['s1'] : ['s1', 's2'])
  } finally {
    peer.close()
  }
})
