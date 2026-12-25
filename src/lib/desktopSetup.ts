import { DESKTOP_SCHEME } from './desktopAuth'

type Client = 'codex' | 'vibe'

function serverOrigin(value: string | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
    if (url.pathname !== '/' || url.search || url.hash) return null
    return url.origin
  } catch {
    return null
  }
}

function canvasFrom(params: URLSearchParams): string | undefined {
  const id = params.get('canvas')
  return id && /^[\w-]{1,128}$/.test(id) ? id : undefined
}

export function desktopSetupLink(client: Client, origin: string, canvasId?: string): string {
  const params = new URLSearchParams({ origin })
  if (canvasId) params.set('canvas', canvasId)
  return `${DESKTOP_SCHEME}://connect/${client}?${params}`
}

/** An external link only opens the setup screen. The user clicks Add
 * inside Doop before anything is written to their configuration. */
export function desktopSetupTarget(client: Client, link: string): string | null {
  try {
    const url = new URL(link)
    if (
      url.protocol !== `${DESKTOP_SCHEME}:` ||
      url.host !== 'connect' ||
      url.pathname !== `/${client}` ||
      url.username ||
      url.password ||
      url.hash
    )
      return null
    const origin = serverOrigin(url.searchParams.get('origin'))
    if (!origin) return null
    const params = new URLSearchParams({ origin })
    const canvas = canvasFrom(url.searchParams)
    if (canvas) params.set('canvas', canvas)
    return `/desktop/connect/${client}?${params}`
  } catch {
    return null
  }
}

export function parseDesktopSetup(search: string, currentOrigin: string): { canvasId?: string } | null {
  const params = new URLSearchParams(search)
  const requested = serverOrigin(params.get('origin'))
  const current = serverOrigin(currentOrigin)
  if (!requested || !current) return null
  const canonical = (origin: string) => (origin === 'https://www.doop.design' ? 'https://doop.design' : origin)
  if (canonical(requested) !== canonical(current)) return null
  return { canvasId: canvasFrom(params) }
}
