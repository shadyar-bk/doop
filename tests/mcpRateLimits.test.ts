import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { createToolContext } from '../server/mcp/context.ts'
import { registerDiscoveryTools } from '../server/mcp/tools/discovery.ts'
import { registerImageTools } from '../server/mcp/tools/images.ts'
import { registerWebsiteTools } from '../server/mcp/tools/imports.ts'
import { takeUploadSlot } from '../server/mcp/rateLimits.ts'
import * as imageSearch from '../server/imageSearch.ts'
import * as inspiration from '../server/inspiration.ts'
import { viewWebsite } from '../server/website.ts'
import { generateImage } from '../server/imageGen.ts'
import { createAsset } from '../server/assets.ts'
import { createImportedWebpageFrame } from '../server/webpageImport.ts'

vi.hoisted(() => {
  vi.stubEnv('MCP_SEARCHES_PER_MIN', '1')
  vi.stubEnv('MCP_IMPORTS_PER_MIN', '1')
  vi.stubEnv('MCP_GENERATIONS_PER_MIN', '2')
  vi.stubEnv('MCP_UPLOADS_PER_MIN', '1')
})
vi.mock('../server/website.ts', () => ({
  viewWebsite: vi.fn(async () => ({
    screenshot: Buffer.from('image'),
    finalUrl: 'https://fixture.invalid',
    text: 'fixture',
  })),
}))
vi.mock('../server/imageGen.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/imageGen.ts')>()),
  generateImage: vi.fn(async () => ({ buf: Buffer.from('image'), preview: { data: 'YWJj', mime: 'image/jpeg' } })),
}))
vi.mock('../server/assets.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/assets.ts')>()),
  createAsset: vi.fn(async () => ({ id: 'asset', ext: 'png' })),
}))
vi.mock('../server/webpageImport.ts', () => ({
  createImportedWebpageFrame: vi.fn(async () => ({
    imported: {},
    frame: { id: 'frame', name: 'Fixture', width: 10, height: 10, html: '<p>fixture</p>', updatedAt: 1, createdAt: 1 },
  })),
}))
vi.mock('../server/imageSearch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/imageSearch.ts')>()),
  photoSearchEnabled: vi.fn(() => true),
  searchPhotos: vi.fn(async () => []),
  lookupLogos: vi.fn(async () => ({ brands: [], vector: [] })),
}))
vi.mock('../server/inspiration.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/inspiration.ts')>()),
  inspirationSearchEnabled: vi.fn(() => true),
  searchInspiration: vi.fn(async () => []),
}))

const clients: Client[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.clearAllMocks()
  for (const client of clients.splice(0)) await client.close()
})
afterAll(() => vi.unstubAllEnvs())

async function connect(ownerId: string) {
  const server = new McpServer({ name: 'limits', version: '1' })
  const ctx = createToolContext('Owner', ownerId)
  ctx.canvasFor = async (id) =>
    id === 'canvas' ? { id, name: 'Test', ownerId, createdAt: 0, updatedAt: 0, frames: [] } : undefined
  registerDiscoveryTools(server, ctx)
  registerImageTools(server, ctx)
  registerWebsiteTools(server, ctx)
  const client = new Client({ name: 'fixture', version: '1' })
  clients.push(client)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  return async (name: string, args: Record<string, unknown>, error = false) => {
    const result = await client.callTool({ name, arguments: { agent_name: 'Reviewer', ...args } })
    const first = (result.content as { text?: string }[])[0]?.text ?? ''
    expect(Boolean(result.isError), first).toBe(error)
    if (error) expect(first).toMatch(/^Error: /)
    return first
  }
}

const search = { query: 'fruit' }
const site = { url: 'https://fixture.invalid/' }
const generate = { canvas_id: 'canvas', prompt: 'a pear' }
const webpage = { canvas_id: 'canvas', ...site }

it('shares search slots across tools but not accounts and rounds the remaining window up', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(0)
  const call = await connect('search')
  const other = await connect('other')
  await call('search_logos', search)
  await other('search_images', search)
  for (const [time, seconds] of [
    [0, 60],
    [51200, 9],
    [59000, 1],
    [59999, 1],
  ] as const) {
    vi.setSystemTime(time)
    for (const tool of ['search_images', 'search_inspiration', 'search_logos', 'view_website']) {
      expect(await call(tool, tool === 'view_website' ? site : search, true)).toContain(
        `Search rate limit reached. Retry in ${seconds}s at the earliest.`,
      )
    }
  }
  expect(imageSearch.searchPhotos).toHaveBeenCalledTimes(1)
  expect(imageSearch.lookupLogos).toHaveBeenCalledTimes(1)
  expect(inspiration.searchInspiration).not.toHaveBeenCalled()
  expect(viewWebsite).not.toHaveBeenCalled()
  vi.setSystemTime(60000)
  await call('view_website', site)
  expect(viewWebsite).toHaveBeenCalledTimes(1)
  vi.setSystemTime(120000)
  await call('search_inspiration', search)
  expect(inspiration.searchInspiration).toHaveBeenCalledTimes(1)
})

it('keeps staggered generation slots separate from imports, searches and uploads', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(0)
  const call = await connect('write')
  await call('generate_image', generate)
  await call('import_webpage', webpage)
  await call('search_logos', search)
  vi.setSystemTime(10000)
  await call('generate_image', generate)
  vi.setSystemTime(52000)
  expect(await call('generate_image', generate, true)).toContain(
    'This call did not start generation. A slot may reopen in 8s',
  )
  expect(await call('import_webpage', webpage, true)).toContain(
    'This call did not start an import. A slot may reopen in 8s',
  )
  expect(generateImage).toHaveBeenCalledTimes(2)
  expect(createAsset).toHaveBeenCalledTimes(2)
  expect(createImportedWebpageFrame).toHaveBeenCalledTimes(1)
  vi.setSystemTime(60000)
  await call('generate_image', generate)
  expect(await call('generate_image', generate, true)).toContain('10s')
  await call('import_webpage', webpage)
  expect(generateImage).toHaveBeenCalledTimes(3)
  expect(createAsset).toHaveBeenCalledTimes(3)
  expect(createImportedWebpageFrame).toHaveBeenCalledTimes(2)
  expect(takeUploadSlot('write')).toBeNull()
  expect(takeUploadSlot('write')).toContain('Retry in 60s, one upload at a time.')
})

it('preserves access, URL, disabled integration and provider errors', async () => {
  const call = await connect('errors')
  for (const [tool, args] of [
    ['generate_image', { ...generate, canvas_id: 'denied' }],
    ['import_webpage', { ...webpage, canvas_id: 'denied' }],
    ['import_webpage', { ...webpage, url: 'file:///invalid' }],
  ] as const) {
    expect(await call(tool, args, true)).not.toMatch(/slot|Retry in/)
  }
  expect(generateImage).not.toHaveBeenCalled()
  expect(createImportedWebpageFrame).not.toHaveBeenCalled()
  await call('import_webpage', webpage)
  vi.mocked(imageSearch.photoSearchEnabled).mockReturnValueOnce(false)
  expect(await call('search_images', search, true)).toContain('not configured')
  vi.mocked(inspiration.inspirationSearchEnabled).mockReturnValueOnce(false)
  expect(await call('search_inspiration', search)).not.toContain('Retry in')
  vi.mocked(imageSearch.lookupLogos).mockRejectedValueOnce(new Error('provider failed'))
  expect(await call('search_logos', search, true)).toBe('Error: provider failed')
  expect(await call('search_images', search, true)).toContain('Search rate limit reached')
})
