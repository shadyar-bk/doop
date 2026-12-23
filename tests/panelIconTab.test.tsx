// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PanelIconTab, PanelTabPanel, PanelTabs, PanelTabsRoot } from '../src/components/ui/panel'

/**
 * The side panel's tab strip, icon-strip style: only the active tab unfolds its label beside the
 * icon. The folded label stays in the DOM, so an inactive tab is still found by its name.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

function Strip({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  return (
    <PanelTabsRoot value={value} onValueChange={onChange}>
      <PanelTabs>
        <PanelIconTab value="tasks" icon={<svg />}>
          Agents
        </PanelIconTab>
        <PanelIconTab value="comments" icon={<svg />}>
          Comments
        </PanelIconTab>
      </PanelTabs>
      <PanelTabPanel value="tasks">agents here</PanelTabPanel>
      <PanelTabPanel value="comments">comments here</PanelTabPanel>
    </PanelTabsRoot>
  )
}

function render(value: string, onChange: (next: string) => void = () => {}) {
  act(() => root.render(<Strip value={value} onChange={onChange} />))
}

const tab = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent?.includes(name))!

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('PanelIconTab', () => {
  it('switches tabs on click', () => {
    let current = 'tasks'
    render('tasks', (next) => {
      current = next
      render(next, () => {})
    })
    act(() => {
      tab('Comments').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    })
    expect(current).toBe('comments')
    expect(container.textContent).toContain('comments here')
    expect(container.textContent).not.toContain('agents here')
  })
})
