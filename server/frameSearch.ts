import vm from 'node:vm'

/**
 * Which frames hold a text or a pattern, with the matches (search_frames): what an agent otherwise reads every
 * frame's HTML to learn, such as where a raw color or a pixel font size is left. It searches the HTML it is handed,
 * which the tool reads in the form agents read and write (compactFrameHtml).
 *
 * A pattern is the caller's regular expression, and JavaScript has no linear-time engine: one that backtracks
 * without end would hold the server's only thread. Matching therefore runs under `MATCH_BUDGET_MS` for the whole
 * call, in a `vm` context, whose timeout stops a regular expression mid-match. Only the expression object and the
 * text go in; the script that runs is the fixed one below. What comes back is bounded too: the frames listed, the
 * matches shown and the text around each.
 */

/** the longest text or pattern a search takes */
export const MAX_SEARCH_CHARS = 200
export const DEFAULT_MATCHES_PER_FRAME = 5
export const MAX_MATCHES_PER_FRAME = 20
/** frames listed with their matches; the totals count every frame */
const MAX_FRAMES_LISTED = 50
/** matches shown across all the frames listed */
const MAX_MATCHES_SHOWN = 100
/** how much of a long match is shown, and of the text either side of it */
const MAX_MATCH_CHARS = 120
const CONTEXT_CHARS = 40
/** what one search may spend matching, over all its frames */
const MATCH_BUDGET_MS = 250
const timedOut = () => ({
  ok: false as const,
  error: `the search was stopped: it took more than ${MATCH_BUDGET_MS} ms to match. Make the pattern simpler, or search one page with page_id.`,
})

export interface SearchedFrame {
  id: string
  name: string
  pageId: string
  html: string
}

interface FrameMatch {
  /** where the match starts in the frame's HTML */
  index: number
  match: string
  /** the match with the text either side of it */
  context: string
}

export interface FrameSearchResult {
  /** frames searched, frames with a match, and matches in all of them */
  searched: number
  matched: number
  matchCount: number
  frames: Array<{ id: string; name: string; pageId: string; count: number; matches?: FrameMatch[] }>
  /** says so when `frames` or their matches were cut short */
  note?: string
}

/* Every match of `expression` in `text`: counts them all, and puts where the first `limit` start and how long
   they are in `found`, an array of this realm. An empty match is no match. */
const MATCHER = new vm.Script(`
  (() => {
    let count = 0
    expression.lastIndex = 0
    for (let match; (match = expression.exec(text)); ) {
      if (!match[0]) {
        expression.lastIndex++
        continue
      }
      count++
      if (found.length < limit * 2) found.push(match.index, match[0].length)
    }
    return count
  })()`)

function expressionFor(find: { query?: string; pattern?: string }): RegExp | string {
  if (!find.query === !find.pattern) return 'pass query (a text) or pattern (a regular expression), one of the two'
  if (find.query) return new RegExp(find.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  try {
    return new RegExp(find.pattern!, 'gi')
  } catch (error) {
    return `pattern is not a regular expression: ${error instanceof Error ? error.message : String(error)}`
  }
}

const shown = (html: string, index: number, length: number): FrameMatch => {
  const end = index + Math.min(length, MAX_MATCH_CHARS)
  const from = Math.max(0, index - CONTEXT_CHARS)
  const to = Math.min(html.length, end + CONTEXT_CHARS)
  return {
    index,
    match: html.slice(index, end),
    context: `${from > 0 ? '…' : ''}${html.slice(from, to)}${to < html.length ? '…' : ''}`,
  }
}

/** The frames among `frames` whose HTML holds the text or the pattern, case ignored, in the order given. */
export function searchFrameHtml(
  frames: readonly SearchedFrame[],
  find: { query?: string; pattern?: string },
  perFrame = DEFAULT_MATCHES_PER_FRAME,
): { ok: true; result: FrameSearchResult } | { ok: false; error: string } {
  const expression = expressionFor(find)
  if (typeof expression === 'string') return { ok: false, error: expression }
  const sandbox = vm.createContext({ expression, text: '', found: [] as number[], limit: perFrame })
  const deadline = performance.now() + MATCH_BUDGET_MS
  const result: FrameSearchResult = { searched: frames.length, matched: 0, matchCount: 0, frames: [] }
  let matchesShown = 0
  for (const frame of frames) {
    const found: number[] = []
    Object.assign(sandbox, { text: frame.html, found })
    const timeout = Math.ceil(deadline - performance.now())
    if (timeout <= 0) return timedOut()
    let count: number
    try {
      count = MATCHER.runInContext(sandbox, { timeout })
    } catch {
      return timedOut()
    }
    if (!count) continue
    result.matched++
    result.matchCount += count
    if (result.frames.length >= MAX_FRAMES_LISTED) continue
    const matches: FrameMatch[] = []
    for (let i = 0; i < found.length && matchesShown < MAX_MATCHES_SHOWN; i += 2, matchesShown++)
      matches.push(shown(frame.html, found[i]!, found[i + 1]!))
    result.frames.push({
      id: frame.id,
      name: frame.name,
      pageId: frame.pageId,
      count,
      ...(matches.length ? { matches } : {}),
    })
  }
  if (result.matched > result.frames.length)
    result.note = `frames lists the first ${result.frames.length} of the ${result.matched} that match: search one page with page_id for the rest.`
  else if (matchesShown >= MAX_MATCHES_SHOWN)
    result.note = `Only the first ${MAX_MATCHES_SHOWN} matches are shown: count is each frame's full number.`
  return { ok: true, result }
}
