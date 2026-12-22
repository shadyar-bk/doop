/* The server's production build only. Keep the sidecars out of the public
   file namespace and never replace the Vite output. */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

const root = path.resolve('dist/assets')
const target = path.join(root, '.encoded')
mkdirSync(target, { recursive: true })
for (const name of readdirSync(root)) {
  if (!/-[\w-]{8}\.(js|css)$/.test(name) || name.includes('.worker-')) continue
  const source = readFileSync(path.join(root, name))
  if (source.length < 16 * 1024) continue
  const gzip = gzipSync(source, { level: 6 })
  const br = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
  if (gzip.length < source.length) writeFileSync(path.join(target, name + '.gz'), gzip)
  if (br.length < source.length) writeFileSync(path.join(target, name + '.br'), br)
}
