import type { Request, Response } from 'express'
import { serveAgentMcp } from './agentMcp.ts'
import { geminiCloudRuns, geminiCloudWorkerFor } from './geminiCloudRuns.ts'
import { store } from './store.ts'
import { canEditCanvas } from './access.ts'
import { isBanned } from './auth.ts'

/** Run-scoped capability; Google credentials never reach Doop's web server. */
export async function handleGeminiCloudMcp(req: Request<{ id: string }>, res: Response) {
  const id = req.params.id ?? ''
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
  const run = geminiCloudRuns.authorized(id, token)
  const canExecute = async () => {
    if (!run || !geminiCloudWorkerFor(run.userId)) return false
    const canvas = await store.load(run.request.canvasId)
    return !!canvas && (await canEditCanvas(run.userId, canvas)) && !(await isBanned(run.userId))
  }
  if (!run || !(await canExecute())) {
    res.status(403).json({ error: 'Gemini cloud run unavailable' })
    return
  }
  return serveAgentMcp(req, res, run.request.tools, (name, input) =>
    geminiCloudRuns.execute(id, token, name, input, canExecute),
  )
}
