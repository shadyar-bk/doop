import { env } from '../env.ts'
import { rateLimiter, type RateLimiter } from '../rateLimit.ts'

/* Per-connecting-user rate limits, each overridable by environment variable
   for self-hosted instances that want a looser cap (see .env.example). The
   defaults are the conservative values that suit the hosted service. */
export const UPLOADS_PER_MIN = env.MCP_UPLOADS_PER_MIN
const uploads = rateLimiter({ limit: UPLOADS_PER_MIN, windowMs: 60_000 })

function take(limiter: RateLimiter, key: string) {
  const now = Date.now()
  if (limiter.take(key, now)) return 0
  return Math.max(1, Math.ceil(limiter.retryAfter(key, now) / 1000))
}

/** Asset and font uploads share a rate limit across requests. */
export function takeUploadSlot(limitKey: string): string | null {
  const retryIn = take(uploads, limitKey)
  if (!retryIn) return null
  return `upload rate limit: at most ${UPLOADS_PER_MIN} uploads a minute per account. Retry in ${retryIn}s, one upload at a time.`
}

/* photo search burns the shared Pexels quota (200 req/hour on the free tier) */
const searches = rateLimiter({ limit: env.MCP_SEARCHES_PER_MIN, windowMs: 60_000 })

/* generation spends the payer's subscription quota or money — keep a burst
   of retries from draining it */
const generations = rateLimiter({ limit: env.MCP_GENERATIONS_PER_MIN, windowMs: 60_000 })

/* importing writes a potentially large HTML frame, so keep it at the same
   conservative per-user rate as the browser UI's import endpoint */
export const imports = rateLimiter({ limit: env.MCP_IMPORTS_PER_MIN, windowMs: 60_000 })

const budgets = { search: searches, generation: generations, import: imports }

/** Only local refusals can say the requested work did not start. */
export function takeToolSlot(budget: keyof typeof budgets, key: string): string | null {
  const seconds = take(budgets[budget], key)
  if (!seconds) return null
  switch (budget) {
    case 'search':
      return `Search rate limit reached. Retry in ${seconds}s at the earliest. Website inspection, image, logo and inspiration searches share this limit.`
    case 'generation':
      return `Image generation rate limit reached. This call did not start generation. A slot may reopen in ${seconds}s.`
    case 'import':
      return `Webpage import rate limit reached. This call did not start an import. A slot may reopen in ${seconds}s.`
  }
}
