import express from 'express'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { mountStaticRoutes } from '../server/routes/static.ts'
import { canvasAppBanner } from '../shared/iosApp.ts'

vi.mock('../server/env.ts', () => ({
  env: { isProduction: true, DEFAULT_LOCALE: 'pt-BR', BETTER_AUTH_URL: 'https://doop.example' },
}))

it('serves the default on every app entry, revalidates HTML and keeps banners canvas-specific', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'doop-static-'))
  const dist = path.join(root, 'dist')
  const app = express()
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    await mkdir(path.join(dist, 'assets'), { recursive: true })
    await writeFile(path.join(dist, 'index.html'), '<html><head></head><body></body></html>')
    await writeFile(path.join(dist, 'other.html'), 'other')
    await writeFile(path.join(dist, 'assets', 'app.js'), 'app')
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    mountStaticRoutes(app)
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`

    for (const route of ['/c/one', '/', '/index.html', '/c/two', '/settings/profile']) {
      const response = await fetch(base + route)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('public, max-age=0')
      const html = await response.text()
      expect(html).toContain('<meta name="doop-locale" content="pt-BR">')
      if (route.startsWith('/c/')) {
        const banner = canvasAppBanner(route.slice(3), 'https://doop.example')
        expect(html).toContain(`<meta name="apple-itunes-app" content="${banner}">`)
      } else expect(html).not.toContain('apple-itunes-app')
      const etag = response.headers.get('etag')
      expect(etag).toBeTruthy()
      const cached = await fetch(base + route, { headers: { 'If-None-Match': etag!, 'Cache-Control': 'max-age=0' } })
      expect(cached.status).toBe(304)
    }

    const other = await fetch(base + '/other.html')
    expect(other.headers.get('cache-control')).toBe('public, max-age=0')
    expect(await other.text()).toBe('other')
    const asset = await fetch(base + '/assets/app.js')
    expect(asset.headers.get('cache-control')).toContain('immutable')
    expect(await asset.text()).toBe('app')
    expect((await fetch(base + '/assets/missing.js')).status).toBe(404)
  } finally {
    vi.restoreAllMocks()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
