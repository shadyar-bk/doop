import type { Request, Response } from 'express'
import { serveAgentMcp } from './agentMcp.ts'
import { geminiCloudRuns, geminiCloudWorkerFor } from './geminiCloudRuns.ts'
import { canRunAgentTool } from './agentRunAccess.ts'

/** Run-scoped capability; Google credentials never reach Doop's web server. */
export async function handleGeminiCloudMcp(req: Request<{ id: string }>, res: Response) {
  const id = req.params.id ?? ''
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
  const run = geminiCloudRuns.authorized(id, token)
  const canExecute = async () => {
    if (!run || !geminiCloudWorkerFor(run.userId)) return false
    return canRunAgentTool(run.userId, run.request.canvasId)
  }
  if (!run || !(await canExecute())) {
    res.status(403).json({ error: 'Gemini cloud run unavailable' })
    return
  }
  return serveAgentMcp(req, res, run.request.tools, (name, input) =>
    geminiCloudRuns.execute(id, token, name, input, canExecute),
  )
}
