import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/* Compare the layout and colors of a component's own frame with an instance. */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', () => ({
  readTasks: async () => ({ tasks: [], feedback: [] }),
  saveCanvas: () => {},
  refreshAssetRefs: () => {},
  saveFrame: () => {},
  saveActivity: () => {},
  saveFrameVersion: () => {},
  saveTask: () => {},
  saveToken: () => {},
  deleteToken: () => {},
  saveComponent: () => {},
  deleteComponent: () => {},
}))

import { buildMcpServer } from '../server/mcp.ts'
import { findBrowserPath, loadFramePage } from '../server/screenshot.ts'
import { store } from '../server/store.ts'
import * as propagation from '../server/propagation.ts'
import { findComponent } from '../server/componentActions.ts'
import { pageColorTokens, type DesignToken } from '../shared/designTokens.ts'

const OWNER = 'owner-1'
const AGENT = { agent_name: 'Tester' }

/* the component of the report: a part as wide as its parent with padding, a heading,
   and text in a token that is light on a dark canvas */
const FIELD = `<div class="f"><h3>Title</h3><div class="f-in">Value</div></div>`
const FIELD_CSS = `.f { width: 100%; color: var(--color-ink); }
.f-in { width: 100%; padding: 8px 12px; border: 1px solid currentColor; }
.f h3 { font-family: monospace; }`
const KIND = { name: 'kind', type: 'enum', options: ['row', 'head'], default: 'row' }
const RESET = '* { margin: 0; box-sizing: border-box; }'
const DARK = [
  { name: '--color-ground', type: 'color', value: '#101014' },
  { name: '--color-ink', type: 'color', value: '#f4f4f5' },
]

let client: Client

type ToolResponse = { content: { type: string; text?: string }[]; isError?: boolean }

/* tool results are whatever JSON each tool returns; the assertions are the type check */
// eslint-disable-next-line typescript/no-explicit-any
async function call(name: string, args: Record<string, unknown>): Promise<{ data: any; isError: boolean }> {
  const response = (await client.callTool({ name, arguments: { ...AGENT, ...args } })) as ToolResponse
  /* instances follow a changed main in the background: tests read the settled canvas */
  await propagation.whenIdle()
  const text = response.content.find((block) => block.type === 'text')?.text ?? ''
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    data = undefined
  }
  return { data, isError: !!response.isError }
}

async function field(canvasId: string, props: unknown[] = [KIND]) {
  const { data } = await call('create_component', {
    canvas_id: canvasId,
    name: 'Field',
    html: FIELD,
    css: FIELD_CSS,
    props,
    width: 320,
    height: 120,
  })
  expect(data.ok).toBe(true)
  return data.main_frame_id as string
}

const mainHtml = (frameId: string) => store.getFrame(frameId)!.html
/** The main's opening tag, as its frame holds it. */
const bodyTag = (frameId: string) => /<body[^>]*>/.exec(mainHtml(frameId))?.[0] ?? ''

beforeEach(async () => {
  for (const c of [...store.canvases.values()]) store.canvases.delete(c.id)
  const server = buildMcpServer('Owner', OWNER)
  client = new Client({ name: 'main-frame-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await client.close()
})

describe('the frame of a main made from markup', () => {
  it('starts with the reset, kept out of the component’s own CSS', async () => {
    const canvas = store.createCanvas('Canvas', OWNER)
    const frameId = await field(canvas.id)
    expect(mainHtml(frameId)).toContain(`<style data-doop-main-reset>${RESET}</style>`)
    const def = findComponent(canvas.id, 'Field')!
    expect(def.css).not.toContain('box-sizing')
    expect(def.rawCss).not.toContain('box-sizing')
  })

  it('takes the canvas’s background and text tokens', async () => {
    const canvas = store.createCanvas('Canvas', OWNER)
    await call('create_tokens', { canvas_id: canvas.id, tokens: DARK })
    const frameId = await field(canvas.id)
    expect(bodyTag(frameId)).toBe(
      '<body style="margin:0;padding:24px;background:var(--color-ground);color:var(--color-ink)">',
    )
  })

  it('takes them under the namespace a canvas prefixes its tokens with', async () => {
    const canvas = store.createCanvas('Canvas', OWNER)
    const tokens = ['--ui-muted-foreground', '--ui-foreground', '--ui-background'].map((name) => ({
      ...DARK[0],
      name,
    }))
    await call('create_tokens', { canvas_id: canvas.id, tokens })
    const frameId = await field(canvas.id)
    expect(bodyTag(frameId)).toBe(
      '<body style="margin:0;padding:24px;background:var(--ui-background);color:var(--ui-foreground)">',
    )
  })

  it('stays unfilled on a canvas that names no background token', async () => {
    const canvas = store.createCanvas('Canvas', OWNER)
    await call('create_tokens', { canvas_id: canvas.id, tokens: [DARK[1], { ...DARK[0], name: '--color-night' }] })
    const frameId = await field(canvas.id)
    expect(bodyTag(frameId)).toBe('<body style="margin:0;padding:24px;background:transparent">')
  })
})

describe('the tokens a main’s frame takes its page from', () => {
  const color = (name: string): DesignToken => ({
    name,
    type: 'color',
    value: '#000',
    order: 0,
    updatedAt: 0,
    updatedBy: 'Ada',
  })

  it('are found by name, the namespaced one first', () => {
    expect(pageColorTokens([color('--foreground'), color('--background')])).toEqual({
      background: '--background',
      text: '--foreground',
    })
    expect(pageColorTokens([color('--surface'), color('--bg'), color('--color-bg')])).toEqual({
      background: '--color-bg',
    })
  })

  it('are found under the one namespace a canvas prefixes its tokens with', () => {
    expect(pageColorTokens([color('--ui-background'), color('--ui-foreground')])).toEqual({
      background: '--ui-background',
      text: '--ui-foreground',
    })
    /* a name with more before the role is a part's color, never the page's */
    const system = ['--ui-muted-foreground', '--ui-primary-foreground', '--ui-foreground', '--ui-background']
    expect(pageColorTokens([...system, '--ui-card-background'].map(color))).toEqual({
      background: '--ui-background',
      text: '--ui-foreground',
    })
    /* the text color of the background's namespace comes before a bare one, which still counts */
    expect(pageColorTokens([color('--foreground'), ...system.map(color)]).text).toBe('--ui-foreground')
    expect(pageColorTokens([color('--md-surface'), color('--ink')])).toEqual({
      background: '--md-surface',
      text: '--ink',
    })
    /* and a token named exactly comes before any namespace */
    expect(pageColorTokens([color('--ui-background'), color('--background')]).background).toBe('--background')
  })

  it('are not guessed where a word names parts: several namespaces, or more than one segment', () => {
    expect(pageColorTokens([color('--card-background'), color('--panel-background')])).toEqual({})
    /* nor is a weaker word tried once the more telling one was no help */
    expect(pageColorTokens([color('--card-background'), color('--panel-background'), color('--card-surface')])).toEqual(
      {},
    )
    expect(pageColorTokens([color('--ui-card-background'), color('--ui-muted-foreground')])).toEqual({})
    /* a text color is taken from the background's namespace or by its exact name, no other */
    expect(pageColorTokens([color('--ui-background'), color('--brand-text')])).toEqual({
      background: '--ui-background',
    })
  })

  it('are colors only, and never a text color alone', () => {
    expect(pageColorTokens([{ ...color('--background'), type: 'spacing' }, color('--color-ink')])).toEqual({})
    expect(pageColorTokens([color('--color-primary')])).toEqual({})
  })
})

interface Seen {
  overflow: number
  headingMargin: string
  headingFont: string
  ink: string
  ground: string
}

/** How the Field in a frame is laid out and painted, in the server's Chromium. */
async function seen(frameId: string): Promise<Seen> {
  const loaded = await loadFramePage(store.getFrame(frameId)!)
  try {
    return await loaded.page.evaluate(() => {
      const root = document.querySelector('.f')!
      const inner = root.querySelector('.f-in')!
      const heading = getComputedStyle(root.querySelector('h3')!)
      return {
        overflow: Math.round(inner.getBoundingClientRect().right - root.getBoundingClientRect().right),
        headingMargin: heading.margin,
        headingFont: heading.fontFamily,
        ink: getComputedStyle(root).color,
        ground: getComputedStyle(document.body).backgroundColor,
      }
    })
  } finally {
    await loaded.close()
  }
}

describe.skipIf(!findBrowserPath())('a main beside an instance with default props', () => {
  it('lays out and paints the same on a canvas whose default theme is dark', async () => {
    const canvas = store.createCanvas('Canvas', OWNER)
    await call('create_tokens', { canvas_id: canvas.id, tokens: DARK })
    const mainFrameId = await field(canvas.id)
    const { data: screen } = await call('create_frame', {
      canvas_id: canvas.id,
      name: 'Screen',
      width: 368,
      height: 168,
      html: `<!doctype html><html><head><style>${RESET}
body { padding: 24px; background: var(--color-ground); color: var(--color-ink); }</style></head><body><doop-use component="Field"></doop-use></body></html>`,
    })

    const instance = await seen(screen.frame.id as string)
    const main = await seen(mainFrameId)
    expect(main).toEqual(instance)
    /* and both are what the design asks for: nothing past its parent, no browser margins,
       light text on the canvas's dark ground */
    expect(main).toEqual({
      overflow: 0,
      headingMargin: '0px',
      headingFont: 'monospace',
      ink: 'rgb(244, 244, 245)',
      ground: 'rgb(16, 16, 20)',
    })
  }, 60_000)
})
