import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import * as actions from '../server/actions.ts'
import { buildMcpServer } from '../server/mcp.ts'
import { RESIDENT_TOOL_NAMES } from '../server/resident.ts'
import { store } from '../server/store.ts'

/* access reads from the server's memory: there is no database here */
vi.mock('../server/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', () => ({
  /* a canvas or a frame that is not in memory has no row either */
  readCanvas: async () => undefined,
  frameCanvasId: async () => undefined,
  readTasks: async () => ({ tasks: [], feedback: [] }),
  saveCanvas: () => {},
  refreshAssetRefs: () => {},
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveActivity: () => {},
  saveFrameVersion: () => {},
  saveComponent: () => {},
}))

/** search_frames as an agent calls it: the frames of a canvas, or of one page, whose HTML holds a text or pattern. */

const page = (body: string) => `<!doctype html><html><body style="margin:0">${body}</body></html>`

const owner = actions.resolveActor({ name: 'Owner', kind: 'user' })
const client = new Client({ name: 'search-frames-test', version: '1.0.0' })
const canvas = store.createCanvas('Search', 'owner')
const second = actions.createCanvasPage(canvas.id, 'Second', owner)!.page.id
const make = (name: string, body: string, pageId?: string) =>
  actions.createFrame(canvas.id, { name, html: page(body), width: 400, height: 300, pageId }, owner)!
const home = make('Home', '<h1 style="color:#0177D3">Welcome</h1>')
const plain = make('Plain', '<p style="color:var(--ink)">No raw color</p>')
const cart = make('Cart', '<button style="background:#0177d3;color:#fff">Buy</button>', second)

type Answer = { isError?: boolean; content: { text: string }[] }

const search = async (args: Record<string, unknown>) =>
  (await client.callTool({ name: 'search_frames', arguments: { canvas_id: canvas.id, ...args } })) as Answer
const found = async (args: Record<string, unknown>) => {
  const answer = await search(args)
  expect(answer.isError).toBeFalsy()
  return JSON.parse(answer.content[0]!.text) as {
    searched: number
    matched: number
    matchCount: number
    frames: Array<{ id: string; name: string; pageId: string; count: number; matches: Array<{ context: string }> }>
  }
}

beforeAll(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildMcpServer('Owner', 'owner').connect(b)
  await client.connect(a)
})

afterAll(() => client.close())

it('answers the frames of a canvas that hold a pattern, with each match', async () => {
  const colors = await found({ pattern: '#[0-9a-f]{3,8}\\b' })
  expect(colors).toMatchObject({ searched: 3, matched: 2, matchCount: 3 })
  expect(colors.frames.map((frame) => [frame.id, frame.name, frame.pageId, frame.count])).toEqual([
    [home.id, 'Home', home.pageId, 1],
    [cart.id, 'Cart', second, 2],
  ])
  expect(colors.frames.map((frame) => frame.id)).not.toContain(plain.id)
})

it('searches the HTML an agent reads with get_frame', async () => {
  const [hit] = (await found({ query: 'welcome' })).frames
  const read = (await client.callTool({ name: 'get_frame', arguments: { frame_id: home.id } })) as Answer
  const { html } = JSON.parse(read.content[0]!.text) as { html: string }
  expect(html).toContain(hit!.matches[0]!.context.replaceAll('…', ''))
})

it('searches one page when asked', async () => {
  const onSecond = await found({ query: '#0177d3', page_id: second })
  expect(onSecond).toMatchObject({ searched: 1, matched: 1 })
  expect(onSecond.frames.map((frame) => frame.id)).toEqual([cart.id])
})

it('refuses an unknown page, a search for nothing, and a canvas the account cannot read', async () => {
  const refused = async (args: Record<string, unknown>) => {
    const answer = await search(args)
    expect(answer.isError).toBe(true)
    return answer.content[0]!.text
  }
  expect(await refused({ query: 'a', page_id: 'no-such-page' })).toContain('No page no-such-page')
  expect(await refused({})).toContain('pass query (a text) or pattern (a regular expression)')
  expect(await refused({ pattern: '(' })).toContain('pattern is not a regular expression')
  expect(await refused({ canvas_id: 'no-such-canvas', query: 'a' })).toContain('no canvas with id no-such-canvas')
})

it('is a tool of the Doop Agent too', () => {
  expect(RESIDENT_TOOL_NAMES).toContain('search_frames')
})
