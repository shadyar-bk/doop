import { setImmediate as nextTurn } from 'node:timers/promises'
import { Piscina } from 'piscina'
import { afterEach, expect, it, vi } from 'vitest'
import { FrameHtmlNotLoadedError, setHtml, setResidentSource, unloadHtml } from '../server/frameHtml.ts'
import { indexedPrototypeLinks, PrototypeScanError } from '../server/prototypeIndex.ts'
import { prototypeReport } from '../server/prototypeTools.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { prototypeLinks } from '../shared/prototype.ts'
import type { Canvas, Frame } from '../shared/types.ts'

const button = (target: string) => '<button data-doop-on="click" data-doop-action="navigate:' + target + '">Go</button>'

function frame(id: string, html: string): Frame {
  return {
    id,
    canvasId: 'c',
    name: id,
    html,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdAt: 0,
    updatedAt: 0,
    updatedBy: 'test',
  }
}

function canvas(...frames: Frame[]): Canvas {
  return { id: 'c', name: 'C', frames, createdAt: 0, updatedAt: 0 }
}

afterEach(() => vi.restoreAllMocks())

it('expires a queued report without waiting for the active scan or cancelling it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const active = indexedPrototypeLinks(canvas(frame('A', button('A'))))
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  const next = canvas(frame('B', button('B')))
  const queued = indexedPrototypeLinks(next)
  deadline.abort()
  await expect(Promise.race([active, queued])).rejects.toBeInstanceOf(PrototypeScanError)
  await expect(active).resolves.toHaveLength(1)
  await expect(indexedPrototypeLinks(next)).resolves.toEqual(prototypeLinks(next))
})

it('starts the next canvas after an active scan expires without another arrival', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await indexedPrototypeLinks(canvas(frame('warm', button('warm'))))
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  const active = indexedPrototypeLinks(canvas(frame('A', '<p>test</p>'.repeat(120_000) + button('A'))))
  const other = { ...canvas(frame('B', button('B'))), id: 'other' }
  const queued = indexedPrototypeLinks(other)
  deadline.abort()
  await expect(active).rejects.toBeInstanceOf(PrototypeScanError)
  await expect(queued).resolves.toEqual(prototypeLinks(other))
})

it('discards a worker reply received after the deadline and rescans on retry', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  const run = vi.spyOn(Piscina.prototype, 'run').mockResolvedValueOnce([''])
  const c = canvas(frame('A', button('A')))
  const active = indexedPrototypeLinks(c)
  expect(run).toHaveBeenCalledOnce()
  deadline.abort()
  await expect(active).rejects.toBeInstanceOf(PrototypeScanError)
  await expect(indexedPrototypeLinks(c)).resolves.toEqual(prototypeLinks(c))
  expect(run).toHaveBeenCalledTimes(2)
})

it('keeps at most eight reports and skips cancelled scans in arrival order', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const run = vi.spyOn(Piscina.prototype, 'run')
  const read = (id: string) => indexedPrototypeLinks({ ...canvas(frame(id, button(id))), id })
  const active = read('active')
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  const cancelled = read('cancelled')
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  const queued = ids.map(read)
  await expect(read('extra')).rejects.toThrow(/busy/)
  expect(run).toHaveBeenCalledOnce()
  deadline.abort()
  await expect(cancelled).rejects.toBeInstanceOf(PrototypeScanError)
  await Promise.all([active, ...queued, read('extra')])
  expect(run.mock.calls.map(([input]) => input.canvasId)).toEqual(['active', ...ids, 'extra'])
})

it('shares one worker scan across simultaneous reads and updates only changed documents', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const a = frame('A', button('B'))
  const b = frame('B', '<p>plain</p>')
  const c = canvas(a, b)
  const reads = await Promise.all([prototypeReport(c), prototypeReport(c), prototypeReport(c)])
  expect(run).toHaveBeenCalledTimes(1)
  expect(reads[0]).toEqual(reads[1])
  expect(reads[0]!.interactions[0]).toMatchObject({ targetName: 'B' })

  b.name = 'Renamed'
  c.frames.reverse()
  expect((await prototypeReport(c)).interactions[0]).toMatchObject({ targetName: 'Renamed' })
  c.frames.shift()
  expect((await prototypeReport(c)).interactions[0]!.problem).toContain('B')
  c.frames.push(b)
  expect((await prototypeReport(c)).interactions[0]!.problem).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(1)

  b.html = button('A')
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1]![0]).toMatchObject({ frames: [{ html: button('A') }] })
  unloadHtml(b)
  await expect(indexedPrototypeLinks(c)).rejects.toBeInstanceOf(FrameHtmlNotLoadedError)
  setHtml(b, '<p>opened again</p>')
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
})

it('batches large canvases, yields to the event loop and keeps metadata and documents from the same turn', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const c = canvas(...Array.from({ length: 8 }, (_, i) => frame(String(i), '<div></div>'.repeat(16_000) + button('7'))))
  const last = c.frames.at(-1)!
  const first = prototypeReport(c)
  last.name = 'changed'
  last.html = button('missing')
  c.frames[0]!.hidden = true
  const next = prototypeReport(c)
  await nextTurn()
  expect(run.mock.calls[0]![0].frames.length).toBeLessThan(c.frames.length)
  const original = await first
  expect(original.pages[0]!.startFrameId).toBe('0')
  expect(original.interactions.at(-1)).toMatchObject({ targetName: '7', frameName: '7' })
  const result = await next
  expect(result.pages[0]!.startFrameId).toBe('1')
  expect(result.interactions.at(-1)).toMatchObject({ targetName: null, frameName: 'changed' })
  expect(await prototypeReport(c)).toEqual(result)
})

it('expands compact instances on the worker and retires results when only the component changes', async () => {
  const doc = frame('A', '')
  const c = canvas(doc)
  const source = '<doop-use component="cbutton001" id="abc123"></doop-use>' as SourceHtml
  const render = vi.fn(() => {
    throw new Error('expanded on main thread')
  })
  for (const target of ['B', 'C']) {
    const def = {
      ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
      rev: 1,
      template: button(target).replace('<button ', '<button data-doop-part="root" '),
    }
    setResidentSource(doc, source, render, 128, undefined, [def])
    expect((await prototypeReport(c)).interactions[0]!.action).toBe('navigate:' + target)
    expect(render).not.toHaveBeenCalled()
  }
})

it('bounds outstanding revisions and recovers from a failed worker without a main-thread retry', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const doc = frame('A', button('A'))
  const c = canvas(doc)
  run.mockRejectedValueOnce(new Error('worker stopped'))
  const failed = Promise.allSettled([indexedPrototypeLinks(c), indexedPrototypeLinks(c)])
  doc.html = button('B')
  const second = indexedPrototypeLinks(c)
  doc.html = button('C')
  await expect(indexedPrototypeLinks(c)).rejects.toThrow(/busy/)
  for (const outcome of await failed) {
    expect(outcome.status).toBe('rejected')
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(PrototypeScanError)
  }
  expect((await second)[0]!.interaction.target).toBe('B')
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
})

it('refuses an oversized scan as a whole and leaves the document eligible for a later read', async () => {
  vi.spyOn(Piscina.prototype, 'run').mockResolvedValueOnce(null)
  const c = canvas(frame('A', button('A')))
  await expect(prototypeReport(c)).rejects.toThrow(/Too many interactions/)
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
})
