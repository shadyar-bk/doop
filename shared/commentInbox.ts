export type InboxKind = 'Codex' | 'Claude' | 'MCP'
export type Recipient = { id: string; label: string; kind: InboxKind; frame?: string; element?: string }
export type Assignment = {
  recipient: Recipient
  generation: string
  state: 'assigned' | 'claimed' | 'answered'
  receipt?: string
  revision?: number
  replyId?: string
}

export function hasInboxLead(text: string) {
  return /^@(codex|claude|mcp)\b/i.test(text.trimStart())
}
export function inboxMention(text: string): InboxKind | undefined {
  const names = text.match(/(?:^|[^\w])@(codex|claude|mcp)\b/gi)
  if (names?.length !== 1 || !text.startsWith('@')) return
  return (['Codex', 'Claude', 'MCP'] as const).find((k) => names[0]!.toLowerCase() === '@' + k.toLowerCase())
}

// A pending reply needs its root even when both have left the recent window.
export function retainedComments<T extends { id: string; parentId?: string; inbox?: Assignment; resolvedAt?: number }>(
  list: T[],
) {
  if (list.length <= 100) return list
  const keep = new Set<string>()
  for (const c of list)
    if (c.inbox && !c.resolvedAt) {
      keep.add(c.id)
      if (c.parentId) keep.add(c.parentId)
    }
  return list.filter((c, i) => i < 100 || keep.has(c.id))
}
