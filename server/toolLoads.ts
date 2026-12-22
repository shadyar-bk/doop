import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { isActorCanvas } from './actorCanvasRegistry.ts'
import { hasGuardedEdit } from './agentPropertyEdits.ts'
import { isCompactCanvasView } from './canvasOverview.ts'
import { settleForRead } from './propagation.ts'
import { store } from './store.ts'
import { detached } from './journal.ts'
import { runOperation } from './workBudget.ts'
import { WriteRefusedError } from './writeRefusal.ts'
import { CanvasLoadConflict } from './canvasLifecycle.ts'

/** The canvases a tool call names: `canvas_id`, and the canvases of
 *  `frame_id` / `frame_ids`, found in memory. The frames whose canvas is not
 *  in memory are listed apart, for `withArgsCanvases` to find by their rows. */
function argsCanvases(args: unknown): { canvasIds: Set<string>; unplaced: string[] } {
  const canvasIds = new Set<string>()
  const unplaced: string[] = []
  if (!args || typeof args !== 'object') return { canvasIds, unplaced }
  const { canvas_id, frame_id, frame_ids } = args as Record<string, unknown>
  if (typeof canvas_id === 'string') canvasIds.add(canvas_id)
  for (const id of [frame_id, ...(Array.isArray(frame_ids) ? frame_ids : [])]) {
    if (typeof id !== 'string') continue
    const canvasId = store.getFrame(id)?.canvasId
    if (canvasId) canvasIds.add(canvasId)
    else unplaced.push(id)
  }
  return { canvasIds, unplaced }
}

/** Load the canvases a tool call names and hold them while `run` works, so
 *  tools keep reading the store synchronously and a slow one (an import
 *  waiting on another service) keeps its canvas (store.load, store.hold). */
export async function withArgsCanvases<T>(args: unknown, run: () => T | Promise<T>, tool = ''): Promise<T> {
  const named = argsCanvases(args)
  /* a frame whose canvas left memory (or no such frame): found by its row, which opens its canvas */
  for (const frameId of named.unplaced) {
    const canvasId = (await store.openFrame(frameId))?.canvasId
    if (canvasId) named.canvasIds.add(canvasId)
  }
  const canvasIds = [...named.canvasIds]
  // A preview chooses one bounded slice after access has been checked.
  const preview = tool === 'get_tokens' && !!args && typeof args === 'object' && 'impact_of' in args
  const input = args as Record<string, unknown> | undefined
  const indexOnly = tool === 'get_canvas' && isCompactCanvasView(input?.view)
  // Compact reads use one document plus the canvas definitions. Keep the broader
  // load for expansion and for ordinary reads from actor-backed canvases.
  const compact = tool === 'get_frame' && !input?.expand_components && !canvasIds.some(isActorCanvas)
  const targeted =
    compact ||
    (tool === 'get_frame' && !!input?.inspect_instances) ||
    (tool === 'update_instances' && hasGuardedEdit(input?.instances))
  const scope = indexOnly
    ? { pages: [], frames: [] }
    : targeted && typeof input?.frame_id === 'string'
      ? { pages: [], frames: [input.frame_id] }
      : undefined
  await Promise.all(
    canvasIds.map((id) => {
      if (scope) return store.loadPages(id, scope.pages, scope.frames)
      return preview ? store.open(id) : store.load(id)
    }),
  )
  const releases = canvasIds.map((id) => store.hold(id, scope))
  try {
    /* a check right after a component change sees it, not the frame as it was queued */
    await settleForRead(tool, canvasIds)
    /* one tool call is one operation: a work budget of its own (server/workBudget.ts) and a
       write boundary of its own (server/journal.ts), committed when the tool returns.
       Detached from the HTTP request that carries it, so the calls of one batch never
       share a boundary and none waits on the response to be sent */
    return await detached(() => runOperation(`mcp ${tool || 'tool'}`, canvasIds[0], run))
  } finally {
    for (const release of releases) release()
  }
}

/** Every tool registered on `server` from here on loads and holds its
 *  canvases. A tool with an input schema is called with (args, extra), one
 *  without with (extra) alone. */
export function loadToolTargets(server: McpServer): void {
  type Register = typeof server.registerTool
  type Callback = Parameters<Register>[2]
  const register: Register = server.registerTool.bind(server)
  server.registerTool = ((name: string, config: Parameters<Register>[1], callback: Callback) =>
    register(name, config, (async (...params: unknown[]) => {
      const forward = () => (callback as (...forwarded: unknown[]) => unknown)(...params)
      try {
        return await (params.length > 1 ? withArgsCanvases(params[0], forward, name) : forward())
      } catch (error) {
        /* A load failed or the operation undid a refused write. Tell the agent why. */
        if (error instanceof WriteRefusedError || error instanceof CanvasLoadConflict)
          return { content: [{ type: 'text' as const, text: `Error: ${error.message}` }], isError: true }
        throw error
      }
    }) as unknown as Callback)) as Register
}
