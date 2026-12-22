import { env } from '../env.ts'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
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
    /* Vite gives every asset a content hash. Keep the rest of dist revalidated. */
    mountAssets(app, path.join(dist, 'assets'))
    app.use(express.static(dist))
    /* a missing bundle or source map is a 404, not the app shell: HTML served
       as a .js or .map breaks module loads and source map resolution */
    app.get('/assets/{*splat}', (_req, res) => res.sendStatus(404))
    /* Safari reads Smart App Banners from the initial document, before React
       mounts. The native app checks the canvas link against its signed-in server. */
    let canvasIndex: string | undefined
    app.get('/c/:canvasId', (req, res) => {
      canvasIndex ??= readFileSync(path.join(dist, 'index.html'), 'utf8')
      const content = canvasAppBanner(req.params.canvasId, new URL(env.BETTER_AUTH_URL).origin)
      res
        .type('html')
        .send(canvasIndex.replace('</head>', `<meta name="apple-itunes-app" content="${content}"></head>`))
    })
    /* `root`: Express 5 refuses a file under a dot folder, and only the part below the root is checked */
    app.get('/{*splat}', (_req, res) => res.sendFile('index.html', { root: dist }))
  }
}

/* Inventory the build once. Keep compressed files under a dot directory so
   express.static cannot serve them directly or infer their MIME type. */
function mountAssets(app: express.Express, root: string) {
  const encoded = path.join(root, '.encoded')
  const sidecars = new Set(existsSync(encoded) ? readdirSync(encoded) : [])
  const variants = new Map<string, string[]>()
  for (const file of existsSync(root) ? readdirSync(root) : []) {
    if (!/^[\w.-]+-[\w-]{8}\.(js|css)$/.test(file) || file.includes('.worker-')) continue
    const available = []
    if (sidecars.has(file + '.br')) available.push('br')
    if (sidecars.has(file + '.gz')) available.push('gzip')
    available.push('identity')
    variants.set(file, available)
  }

  const caching = { immutable: true, maxAge: '1y' }
  const compressed = { root: encoded, ...caching }
  app.get('/assets/:file', (req, res, next) => {
    const file = req.params.file
    const available = variants.get(file)
    if (!available) return next()
    res.vary('Accept-Encoding')
    /* Browsers usually offer gzip before br without weights. Prefer the
       smaller Brotli file for that tie. Delegate weighted lists to Express. */
    const offer = req.get('Accept-Encoding') ?? ''
    const preferBr = !offer.includes(';') && /(?:^|,)\s*br\s*(?:,|$)/i.test(offer)
    function sendVariant(choices: string[]): void {
      const encoding = preferBr && choices.includes('br') ? 'br' : req.acceptsEncodings(choices)
      if (!encoding) return void res.status(406).end()
      if (encoding === 'identity') return next()

      res.type(path.extname(file))
      res.set('Content-Encoding', encoding)
      res.set('ETag', `W/"${file}-${encoding}"`)
      /* A weak entity tag cannot validate an If-Range request. */
      const options = req.get('If-Range')?.startsWith('W/') ? { ...compressed, acceptRanges: false } : compressed
      res.sendFile(file + (encoding === 'br' ? '.br' : '.gz'), options, (error) => {
        if (!error) return
        if (res.headersSent) return next(error)
        /* The error handler returns plain JSON. Keep Vary and a 416's
         Content-Range but drop the file's representation and cache policy. */
        for (const header of [
          'Content-Encoding',
          'Content-Type',
          'ETag',
          'Cache-Control',
          'Last-Modified',
          'Accept-Ranges',
          'Content-Length',
        ]) {
          res.removeHeader(header)
        }
        if (!('status' in error) || error.status !== 404) return next(error)
        sendVariant(choices.filter((choice) => choice !== encoding))
      })
    }
    sendVariant(available)
  })
  app.use('/assets', express.static(root, caching))
}
