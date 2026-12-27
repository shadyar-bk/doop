import type { ElementComment } from './types.ts'
export type InboxKind = 'Codex' | 'Claude' | 'MCP'
export type Routing = { kind?: InboxKind | 'person'; lost?: boolean; applied?: number; editDigest?: string }
export function destination(c: { text: string; routing?: Routing }) {
  return c.routing?.kind === 'person' ? undefined : (c.routing?.kind ?? inboxMention(c.text))
}
export function conflictingDestinations(roleText: string, resident: boolean) {
  const names = roleText.match(/(?:^|\s)@(codex|claude|mcp)\b/gi) ?? []
  return names.length > 1 || (resident && names.length > 0)
}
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
export function retainedComments<
  T extends { id: string; parentId?: string; inbox?: Assignment; routing?: Routing; resolvedAt?: number },
>(list: T[]) {
  if (list.length <= 100) return list
  const keep = new Set<string>()
  for (const c of list)
    if ((c.inbox || (c.routing?.kind && c.routing.kind !== 'person')) && !c.resolvedAt) {
      if (c.inbox?.replyId) keep.add(c.inbox.replyId)
      keep.add(c.id)
      if (c.parentId) keep.add(c.parentId)
    }
  return list.filter((c, i) => i < 100 || keep.has(c.id))
}

// Committed replies can arrive after a newer comment, both here and in the room.
export function insertByTime(list: ElementComment[], comment: ElementComment) {
  const index = list.findIndex((c) => c.at < comment.at)
  const next = list.slice()
  next.splice(index < 0 ? list.length : index, 0, comment)
  return retainedComments(next)
}
