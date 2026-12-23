import { describe, expect, it } from 'vitest'
import { COMPONENTS, COMPOSE_CHECK, DESIGN_BRIEF, DOOP_GUIDE, FRAME_STYLES, SYSTEM_FIRST } from '../server/guide'
import { RESIDENT_TOOLS, systemFor } from '../server/resident'
import { AGENT_ROLES } from '../shared/agents'

/**
 * An agent designs without tokens or components when nothing it reads mentions them, so every
 * section of the guidance reaches MCP agents and each resident role in the same words, and the
 * tools that write HTML carry the check. What the sections say is left to server/guide.ts.
 */
describe('tokens and components in the agent guidance', () => {
  it('reaches MCP agents and every resident role in the same words', () => {
    for (const section of [SYSTEM_FIRST, DESIGN_BRIEF, FRAME_STYLES]) expect(DOOP_GUIDE).toContain(section)
    for (const role of AGENT_ROLES)
      for (const section of [SYSTEM_FIRST, DESIGN_BRIEF, FRAME_STYLES, COMPONENTS])
        expect(systemFor(role)).toContain(section)
  })

  it('asks for the check at the moment HTML is written, over MCP and in the resident', async () => {
    const { buildMcpServer } = await import('../server/mcp')
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
    const server = buildMcpServer('Test Owner', 'test-owner-id')
    const client = new Client({ name: 'guidance-test', version: '1.0.0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    await client.connect(a)
    const { tools } = await client.listTools()
    await client.close()
    for (const name of ['create_frame', 'append_frame_html', 'set_frame_html'])
      expect(tools.find((tool) => tool.name === name)?.description).toContain(COMPOSE_CHECK)
    for (const name of ['create_frame', 'set_frame_html', 'begin_frame_rewrite'])
      expect(RESIDENT_TOOLS.find((tool) => tool.name === name)?.description).toContain(COMPOSE_CHECK)
  })
})
