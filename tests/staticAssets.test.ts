import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { get, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import express from 'express'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { routeErrorAnswer } from '../server/http.ts'
import { mountStaticRoutes } from '../server/routes/static.ts'

vi.mock('../server/env.ts', () => ({ env: { isProduction: true, BETTER_AUTH_URL: 'https://doop.example' } }))

const root = mkdtempSync(path.join(tmpdir(), 'doop-static-'))
const assets = path.join(root, 'dist/assets')
const js = 'app-ABCd_123.js'
const css = 'app-Abc-1234.css'
const removed = 'gone-12345678.css'
const body = '/* hello */\n'.repeat(3000)
let server: Server
let origin: string

beforeAll(async () => {
  mkdirSync(assets, { recursive: true })
  for (const name of [js, css, removed, 'frame.worker-12345678.js', 'fixed.js', js + '.map'])
    writeFileSync(path.join(assets, name), body)
  writeFileSync(path.join(assets, 'small-12345678.js'), 'small')
  writeFileSync(path.join(root, 'dist/index.html'), '<head></head>')
  const script = path.resolve('scripts/precompress.mjs')
  const app = express()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  try {
    const legacy = express()
    mountStaticRoutes(legacy)
    app.use('/legacy', legacy)
    execFileSync(process.execPath, [script], { cwd: root })
    rmSync(path.join(assets, '.encoded', css + '.br'))
    mountStaticRoutes(app)
    app.use(routeErrorAnswer)
  } finally {
    vi.restoreAllMocks()
  }
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve())
  })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
  server?.close()
  rmSync(root, { recursive: true, force: true })
})

/* Fetch would decode the response and supply its own Accept-Encoding. */
function request(file: string, encoding?: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; bytes: Buffer }>(
    (resolve, reject) => {
      if (encoding !== undefined) headers['accept-encoding'] = encoding
      get(origin + '/assets/' + file, { method, headers }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }))
        res.on('error', reject)
      }).on('error', reject)
    },
  )
}

it('serves an older build inventoried before any variants exist', async () => {
  const url = origin + '/legacy/assets/' + js
  const result = await fetch(url, { headers: { 'Accept-Encoding': 'br, gzip' } })
  expect(result.headers.get('content-encoding')).toBeNull()
  expect(await result.text()).toBe(body)
  const refused = await fetch(url, { headers: { 'Accept-Encoding': 'br, identity;q=0' } })
  expect(refused.status).toBe(406)
})

it.each([
  [undefined, undefined],
  ['', undefined],
  ['br, gzip', 'br'],
  ['gzip, deflate, br', 'br'],
  ['br;q=0.3, gzip;q=0.9', 'gzip'],
  ['br;q=0, *;q=1', 'gzip'],
  ['identity;q=1, gzip;q=0.2', undefined],
  ['gzip;q=0, br;q=0', undefined],
] as const)('negotiates %s and preserves the original bytes', async (header, expected) => {
  const { status, headers, bytes } = await request(js, header)
  expect(status).toBe(200)
  expect(headers.vary).toContain('Accept-Encoding')
  expect(headers['content-encoding']).toBe(expected)
  expect(headers['content-type']).toContain('javascript')
  expect(headers['cache-control']).toContain('immutable')
  expect(
    (expected === 'br' ? brotliDecompressSync(bytes) : expected === 'gzip' ? gunzipSync(bytes) : bytes).toString(),
  ).toBe(body)
})

it('negotiates only available representations and respects exclusions', async () => {
  const result = await request(css, 'br, gzip')
  expect(result.headers['content-encoding']).toBe('gzip')
  expect(result.headers['content-type']).toContain('text/css')
  expect((await request(css, 'br, identity;q=0')).status).toBe(406)
  expect((await request(js, '*;q=0')).status).toBe(406)
  expect((await request('small-12345678.js', 'identity;q=0')).status).toBe(406)
  for (const file of ['small-12345678.js', 'frame.worker-12345678.js', 'fixed.js', js + '.map']) {
    expect((await request(file, 'br, gzip')).headers['content-encoding']).toBeUndefined()
  }
  for (const file of ['missing.js', 'missing.js.map', '.encoded/' + js + '.br'])
    expect((await request(file, 'br')).status).toBe(404)
})

it('validates, ranges and measures the selected representation', async () => {
  const { headers, bytes } = await request(js, 'br')
  const tag = headers.etag!
  const head = await request(js, 'br', {}, 'HEAD')
  expect(head.bytes.length).toBe(0)
  expect(head.headers['content-length']).toBe(String(bytes.length))
  const fresh = await request(js, 'br', { 'if-none-match': tag })
  expect(fresh.status).toBe(304)
  expect(fresh.headers.vary).toContain('Accept-Encoding')
  for (const encoding of ['identity', 'gzip'])
    expect((await request(js, encoding, { 'if-none-match': tag })).status).toBe(200)
  const partial = await request(js, 'br', { range: 'bytes=1-3' })
  expect(partial.status).toBe(206)
  expect(partial.bytes).toEqual(bytes.subarray(1, 4))
  expect(partial.headers['content-range']).toBe(`bytes 1-3/${bytes.length}`)
})

it('keeps the app shell revalidated and the canvas banner specific to its link', async () => {
  const shell = await fetch(origin)
  expect(shell.headers.get('cache-control')).toContain('max-age=0')
  expect(await shell.text()).not.toContain('apple-itunes-app')
  const canvas = await fetch(origin + '/c/example')
  expect(await canvas.text()).toContain('doop://canvas/example')
})

it('ignores weak, stale and cross-encoding If-Range validators', async () => {
  const br = await request(js, 'br')
  const gzip = await request(js, 'gzip')
  for (const tag of [br.headers.etag!, gzip.headers.etag!, '"stale"', 'Sun, 06 Nov 1994 08:49:37 GMT']) {
    const response = await request(js, 'br', { range: 'bytes=1-3', 'if-range': tag })
    expect(response.status).toBe(200)
    expect(response.bytes).toEqual(br.bytes)
  }
})

it('does not send compressed file headers on a JSON error', async () => {
  for (const [status, headers] of [
    [416, { range: 'bytes=999999-' }],
    [412, { 'if-match': '"missing"' }],
  ] as const) {
    const result = await request(js, 'br', headers)
    expect(result.status).toBe(status)
    expect(result.headers['content-type']).toContain('application/json')
    expect(result.headers['content-encoding']).toBeUndefined()
    expect(result.headers['cache-control']).toBeUndefined()
    expect(JSON.parse(result.bytes.toString())).toHaveProperty('error')
    if (status === 416) expect(result.headers['content-range']).toMatch(/^bytes \*\/\d+$/)
  }
})

it('falls back safely if a variant disappears after startup', async () => {
  rmSync(path.join(assets, '.encoded', removed + '.gz'))
  const result = await request(removed, 'gzip')
  expect(result.status).toBe(200)
  expect(result.headers['content-encoding']).toBeUndefined()
  expect(result.bytes.toString()).toBe(body)
  expect((await request(removed, 'gzip, identity;q=0')).status).toBe(406)
})
