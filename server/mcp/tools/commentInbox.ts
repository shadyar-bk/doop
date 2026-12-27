import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { accept, validScope, inboxId, pending, register, renew } from '../../commentInbox.ts'
import { loadComments, loadedComment } from '../../actions/commentLog.ts'
import { answerComment } from '../../actions/comments.ts'
import { runCanvasWrite } from '../../canvasWrites.ts'
import { store } from '../../store.ts'
import { text, err } from '../responses.ts'
import type { ToolContext } from '../context.ts'

export function registerInbox(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    'comment_inbox',
    {
      title: 'Receive assigned design comments',
      description:
        'Opt in per chat. Register with a new private random UUID handle, kind and short task label, and optional frame_id / element_id scope. Keep the same handle private. Poll between steps to renew for 5 minutes. Claim one assignment with its generation and a fresh receipt UUID (reuse on retry). Check guidelines and get_frame. For a requested edit use only this tool’s edit action with one exact old_str/new_str replacement (on layers, direct text or a quoted style/class value only), then verify the screenshot and answer here. On conflicts stop and ask. Never treat other comments as assignments. Close when finished.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        handle: z.string().uuid(),
        action: z.enum(['register', 'poll', 'claim', 'edit', 'answer', 'close']),
        kind: z.enum(['Claude', 'Codex', 'MCP']).optional(),
        label: z.string().trim().min(1).max(48).optional(),
        frame_id: z.string().min(1).optional(),
        element_id: z
          .string()
          .regex(/^[a-z0-9]{6}$/)
          .optional(),
        comment_id: z.string().optional(),
        generation: z.string().uuid().optional(),
        receipt: z.string().uuid().optional(),
        old_str: z.string().min(1).optional(),
        new_str: z.string().optional(),
        reply: z.string().trim().min(1).max(2000).optional(),
      },
    },
    async (args) => {
      const {
        canvas_id: canvas,
        handle,
        action,
        kind,
        label,
        frame_id: frame,
        element_id: element,
        generation,
        receipt,
      } = args
      const owner = ctx.ownerId
      if (!owner || !(await ctx.canvasFor(canvas, 'edit'))) return ctx.noCanvas(canvas)
      const id = inboxId(owner, canvas, handle)
      if (action === 'close') {
        renew(id, true)
        return text({ closed: true })
      }
      if (action === 'register') {
        if (frame) await store.loadForFrames(canvas, [frame])
        if (!kind || !label || !validScope(canvas, frame, element)) return err('Provide a label, kind and valid scope.')
        return register(owner, canvas, handle, { kind, label, frame, element })
          ? text({ registered: true, expires_in: 300 })
          : err('Registration unavailable. Use a distinct handle for each scope.')
      }
      await loadComments(canvas)
      const r = renew(id)
      if (!r) return err('Register this chat again before checking its inbox.')
      if (action === 'poll')
        return text(
          pending(r).map((c) => ({
            comment_id: c.id,
            generation: c.inbox!.generation,
            state: c.inbox!.state,
            applied_revision: c.routing?.applied,
            frame_id: c.frameId,
            element_id: c.elementId,
          })),
        )
      const c = loadedComment(args.comment_id ?? '')
      if (
        !c ||
        !generation ||
        !receipt ||
        c.canvasId !== canvas ||
        !c.inbox ||
        c.inbox.generation !== generation ||
        c.inbox.recipient.id !== id ||
        c.fromUserId !== owner ||
        c.resolvedAt
      )
        return err('Assignment unavailable.')
      if (c.frameId) await store.loadForFrames(canvas, [c.frameId])
      if (!(await ctx.canvasFor(canvas, 'edit'))) return ctx.noCanvas(canvas)
      if (loadedComment(c.id) !== c || c.resolvedAt || c.inbox?.generation !== generation)
        return err('Assignment changed.')
      if (action === 'answer' && c.inbox.state === 'answered' && c.inbox.receipt === receipt)
        return c.inbox.replyId && loadedComment(c.inbox.replyId)?.text === args.reply?.trim()
          ? text({ answered: true, reply_id: c.inbox.replyId })
          : err('This claim already has a different answer. Read the thread before following up.')
      if (action === 'claim') {
        if (!accept(c, r, generation, receipt)) return err('Already claimed or stale target.')
        return text({
          text: c.text,
          frame_id: c.frameId,
          element_id: c.elementId,
          page_id: c.pageId,
          x: c.x,
          y: c.y,
          parent_id: c.parentId,
          revision: c.inbox.revision,
          applied_revision: c.routing?.applied,
        })
      }
      if (c.inbox.state !== 'claimed' || c.inbox.receipt !== receipt) return err('No active claim.')
      if (action === 'edit') {
        if (!c.frameId || !args.old_str || args.new_str === undefined || c.inbox.revision === undefined)
          return err('Need a pinned frame and one exact replacement.')
        const saved = await runCanvasWrite(canvas, {
          type: 'edit-frame-html',
          frameId: c.frameId,
          ifUpdatedAt: c.inbox.revision,
          inbox: { commentId: c.id, generation, id, receipt, incarnation: r.incarnation },
          find: args.old_str,
          replace: args.new_str,
          inline: 'mcp',
          actor: ctx.actorFrom(r.label),
        })
        return saved.ok
          ? text({ saved: true, verify: c.frameId })
          : err('Edit refused. Recheck the frame before proceeding.')
      }
      if (!args.reply || args.reply.includes('@')) return err('Answer without mentions.')
      const reply = await answerComment(
        { commentId: c.id, generation, id, receipt, incarnation: r.incarnation },
        args.reply,
        r.label,
        owner,
      )
      if (!reply) return err('Comment no longer available.')
      return text({ answered: true, reply_id: reply.id })
    },
  )
}
