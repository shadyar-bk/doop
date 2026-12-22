import { setEngineParsers } from '../shared/componentEngine.ts'
import type { ComponentDef } from '../shared/components.ts'
import { readStored, type WakeNotice } from '../shared/frameWake.ts'
import { parseBudget, type ParseLimits } from '../shared/parseBudget.ts'
import { verifyCompactRead } from './compactResident.ts'

type Input = { canvasId: string; id: string; stored: string; defs: readonly ComponentDef[]; limits: ParseLimits }
const budget = parseBudget()
setEngineParsers(budget.parsers)

/** Expansion and the optional lossless round trip each have their own
 * parse budget. A short reference can still render a deep component tree. */
export default function prepare({ canvasId, id, stored, defs, limits }: Input) {
  // Report from the server, where the per-process limiter and telemetry live.
  // A repeated broken reference should not generate an unbounded reply.
  const notices = new Map<Exclude<WakeNotice['kind'], 'placeheld'>, string | undefined>()
  const { html: view, upgraded } = readStored(stored, defs, id, {
    budget,
    limits,
    notify(_, notice) {
      if (notice.kind !== 'placeheld') notices.set(notice.kind, 'id' in notice ? notice.id : undefined)
    },
  })
  if (view === stored) return { upgraded, notices }
  const verified = budget.run(() => verifyCompactRead(canvasId, id, stored, view, defs), limits) ?? null
  return { view, verified, upgraded, notices }
}
