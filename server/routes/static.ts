import { env } from '../env.ts'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { canvasAppBanner } from '../../shared/iosApp.ts'

export function mountStaticRoutes(app: express.Express): void {
  /* robots + minimal sitemap for every deployment */
  app.get('/robots.txt', (_req, res) => {
    res
      .type('text/plain')
      .send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /c/\n\nSitemap: ${env.BETTER_AUTH_URL}/sitemap.xml\n`)
  })
  app.get('/sitemap.xml', (_req, res) => {
    res
      .type('application/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${env.BETTER_AUTH_URL}/</loc></url>\n</urlset>\n`,
      )
  })

  /* production: serve the built client */
  if (env.isProduction) {
    const dist = path.join(process.cwd(), 'dist')
    /* The validated deployment default is public. Include it in the first
       response so the client can render without waiting for /api/locale-config. */
    let index: string | undefined
    const sendIndex: express.RequestHandler = (req, res) => {
      index ??= readFileSync(path.join(dist, 'index.html'), 'utf8').replace(
        '</head>',
        `<meta name="doop-locale" content="${env.DEFAULT_LOCALE}"></head>`,
      )
      let html = index
      /* Safari reads the Smart App Banner before React mounts. Keep each
         canvas link out of the shared document. */
      const { canvasId } = req.params
      if (typeof canvasId === 'string') {
        const content = canvasAppBanner(canvasId, new URL(env.BETTER_AUTH_URL).origin)
        html = html.replace('</head>', `<meta name="apple-itunes-app" content="${content}"></head>`)
      }
      res.set('Cache-Control', 'public, max-age=0').type('html').send(html)
    }
    /* Handle direct index requests before static middleware serves the raw file. */
    app.get(['/', '/index.html'], sendIndex)
    /* Vite gives every asset a content hash. Keep the rest of dist revalidated. */
    app.use('/assets', express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }))
    app.use(express.static(dist))
    /* a missing bundle or source map is a 404, not the app shell: HTML served
       as a .js or .map breaks module loads and source map resolution */
    app.get('/assets/{*splat}', (_req, res) => res.sendStatus(404))
    app.get('/c/:canvasId', sendIndex)
    app.get('/{*splat}', sendIndex)
  }
}
