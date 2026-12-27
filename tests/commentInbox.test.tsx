// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi } from 'vitest'
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'me' } } }) } }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
import { CommentInbox } from '../src/components/CommentInbox'
import { api } from '../src/lib/api'
import type { ElementComment } from '../shared/types'
import { inboxMention, retainedComments } from '../shared/commentInbox'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('requires a specific chat and confirmation, then handles a stale selection', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const c = { id: 'pin', text: '@Codex help' } as ElementComment
  const choices = Array.from({ length: 100 }, (_, i) => ({
    kind: 'Codex' as const,
    label: 'Hero',
    id: String(i).padStart(6, '0'),
  }))
  const preview = vi.spyOn(api, 'inboxChoices').mockResolvedValue({ choices, version: 'v1' })
  const assign = vi.spyOn(api, 'assignComment').mockRejectedValue(new Error('changed'))
  const click = async (text: string) =>
    act(async () => {
      ;[...container.querySelectorAll('button')].find((b) => b.textContent === text)!.click()
    })
  try {
    act(() => root.render(<CommentInbox comment={c} canAssign />))
    await click('Choose chat')
    expect(preview).toHaveBeenCalledWith('pin')
    const select = container.querySelector('select')!
    expect(select.options.length).toBe(101)
    await click('Assign')
    expect(assign).not.toHaveBeenCalled()
    act(() => {
      select.value = '000079'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(assign).not.toHaveBeenCalled()
    await click('Assign')
    expect(assign).toHaveBeenCalledWith('pin', 'v1', '000079')
    expect(container.querySelector('[role=alert]')).toBeTruthy()
    expect(container.querySelector('select')).toBeNull()
    act(() =>
      root.render(
        <CommentInbox
          comment={{ ...c, inbox: { recipient: choices[0]!, state: 'claimed', generation: 'x' } }}
          canAssign={false}
        />,
      ),
    )
    expect(container.textContent).toContain('Picked up')
    expect(container.querySelector('button')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  }
})
it('recognizes single leading mentions only', () => {
  for (const text of ['quote @MCP', '@Claude @Codex', '@MCPs', 'someone@example.com', '“@MCP”'])
    expect(inboxMention(text)).toBeUndefined()
  expect(inboxMention('@codex: help')).toBe('Codex')
})
it('retains the assigned reply and its root after 100 new comments', () => {
  const list = Array.from({ length: 105 }, (_, i) => ({ id: String(i) }))
  const reply = {
    id: 'reply',
    parentId: '103',
    inbox: { recipient: { id: 'r', kind: 'MCP' as const, label: 'r' }, generation: 'g', state: 'assigned' as const },
  }
  expect(retainedComments([...list, reply]).slice(100)).toEqual([list[103], reply])
})

it('requires reattachment before assignment and displays the prior change on a valid layer', () => {
  const node = document.createElement('div')
  const root = createRoot(node)
  const c = { id: 'p', text: '@MCP help', frameId: 'f' } as ElementComment
  try {
    act(() => root.render(<CommentInbox canAssign comment={{ ...c, routing: { lost: true } }} />))
    expect(node.textContent).toContain('Reattach')
    expect(node.querySelector('button')).toBeNull()
    act(() => root.render(<CommentInbox canAssign comment={{ ...c, elementId: 'layer1', routing: { applied: 12 } }} />))
    expect(node.textContent).toContain('Layer layer1')
    expect(node.textContent).toContain('Already changed')
    expect(node.querySelector('button')).toBeTruthy()
  } finally {
    act(() => root.unmount())
  }
})
