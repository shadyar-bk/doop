import type express from 'express'
import { afterEach, expect, it, vi } from 'vitest'
import { maxFrameViewBytes } from '../shared/frameViews.ts'
import type { Canvas, Frame } from '../shared/types.ts'

type Finish = (error: Error | null, data?: Buffer) => void
const compress = vi.hoisted(() => vi.fn<(body: Buffer, options: { signal: AbortSignal }, done: Finish) => void>())
vi.mock('node:zlib', async (original) => ({ ...(await original<typeof import('node:zlib')>()), gzip: compress }))
vi.mock('../server/middleware/canvasAccess.ts', () => ({ requireCanvas: vi.fn() }))

const { store } = await import('../server/store.ts')
const { requireCanvas } = await import('../server/middleware/canvasAccess.ts')
const { mountCanvasRoutes } = await import('../server/routes/canvases.ts')

afterEach(() => vi.restoreAllMocks())

function reader(size = 2048) {
  const canvas = { id: 'c' } as Canvas
  const frame = { id: 'f', html: 'x'.repeat(size), updatedAt: 1 } as Frame
  vi.mocked(requireCanvas).mockResolvedValue(canvas)
  vi.spyOn(store, 'getCanvas').mockReturnValue(canvas)
  vi.spyOn(store, 'frameViewReader').mockResolvedValue({ read: () => frame, reached: () => true, revision: () => 1 })
  const get = vi.fn()
  mountCanvasRoutes({ get, post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } as unknown as express.Express)
  const handle = get.mock.calls.find(([path]) => path.endsWith('/frame-views'))![1]

  function read(allowPlain = true) {
    const controller = new AbortController()
    const req = {
      params: { id: 'c' },
      url: '?frameId=f&mode=source&renderer=worker',
      method: 'GET',
      signal: controller.signal,
      acceptsEncodings: (first: string) => (first === 'gzip' || allowPlain ? first : false),
    }
    const res = {
      set: vi.fn().mockReturnThis(),
      vary: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      hasHeader: () => false,
      send: vi.fn(),
    }
    const sent: Promise<void> = handle(req, res)
    return { controller, res, sent }
  }

  // Hold the actual route at gzip while access, the connection or other requests change.
  async function pending(allowPlain = true) {
    const started = new Promise<{ body: Buffer; signal: AbortSignal; finish: Finish }>((resolve) => {
      compress.mockImplementationOnce((body, { signal }, finish) => resolve({ body, signal, finish }))
    })
    const request = read(allowPlain)
    return { ...request, ...(await started) }
  }
  return { read, pending }
}

it.each([true, false])(
  'withholds the page when access is revoked during gzip (smaller output: %s)',
  async (smaller) => {
    const { res, sent, body, finish } = await reader().pending()
    vi.mocked(requireCanvas).mockResolvedValue(null)
    finish(null, smaller ? Buffer.alloc(10) : body)
    await sent
    expect(res.send).not.toHaveBeenCalled()
  },
)

it('cancels gzip on disconnect and sends nothing', async () => {
  const { controller, signal, res, sent, finish } = await reader().pending()
  controller.abort()
  expect(signal.aborted).toBe(true)
  finish(new Error('aborted'))
  await sent
  expect(res.send).not.toHaveBeenCalled()
})

it('keeps the original JSON when gzip would grow it', async () => {
  const { body, res, sent, finish } = await reader().pending()
  finish(null, Buffer.alloc(body.length + 1))
  await sent
  expect(res.set).not.toHaveBeenCalledWith('Content-Encoding', 'gzip')
  expect(res.send).toHaveBeenCalledWith(body)
})

it('skips optional compression under load and releases capacity after disconnects', async () => {
  const { pending, read } = reader(maxFrameViewBytes - 512)
  const first = await pending()
  const second = await pending()
  const plain = read()
  await plain.sent
  expect(first.body.equals(plain.res.send.mock.calls[0]![0])).toBe(true)
  const required = await pending(false)
  required.finish(null, required.body)
  await required.sent
  expect(required.res.set).toHaveBeenCalledWith('Content-Encoding', 'gzip')
  first.controller.abort()
  first.finish(new Error('aborted'))
  await first.sent
  const retry = await pending()
  for (const page of [second, retry]) {
    page.finish(null, Buffer.alloc(10))
    await page.sent
    expect(page.res.set).toHaveBeenCalledWith('Content-Encoding', 'gzip')
  }
})
