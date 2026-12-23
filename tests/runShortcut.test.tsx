// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Automation, AutomationRun } from '../shared/automations'
import { isRunShortcut, RUN_SHORTCUT_HINT } from '../src/lib/keys'
import { TooltipProvider } from '../src/components/ui/tooltip'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  getAutomation: vi.fn(),
  listCanvases: vi.fn(),
  integrations: vi.fn(),
  updateAutomation: vi.fn(),
  runAutomation: vi.fn(),
  listRuns: vi.fn(),
  canvasTeam: vi.fn(),
  capture: vi.fn(),
}))

vi.mock('../src/lib/navigate', () => ({ navigate: vi.fn() }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: mocks.capture } }))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getAutomation: mocks.getAutomation,
      listCanvases: mocks.listCanvases,
      integrations: mocks.integrations,
      updateAutomation: mocks.updateAutomation,
      runAutomation: mocks.runAutomation,
      listRuns: mocks.listRuns,
      canvasTeam: mocks.canvasTeam,
    },
  }
})

const { AutomationEditor } = await import('../src/pages/AutomationEditor')

function sampleAutomation(over: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-1',
    name: 'Daily Review',
    enabled: true,
    trigger: { type: 'schedule' },
    schedule: { kind: 'daily', weekday: 1, hour: 9, minute: 0, tz: 'UTC' },
    steps: [
      {
        id: 's1',
        type: 'agent',
        title: 'Review Step',
        prompt: 'Review the latest designs',
        roles: ['doop'],
        canvasId: 'c1',
      },
    ],
    nextRunAt: Date.now() + 3600000,
    lastRun: null,
    createdAt: Date.now() - 86400000,
    updatedAt: Date.now() - 86400000,
    ...over,
  }
}

function sampleRun(over: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: 'run-1',
    automationId: 'auto-1',
    startedAt: Date.now(),
    endedAt: Date.now() + 1000,
    status: 'ok',
    summary: '1 card queued',
    error: null,
    canvasId: 'c1',
    failure: null,
    ...over,
  }
}

describe('isRunShortcut', () => {
  const chord = (over: Partial<Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>>) => ({
    key: 'Enter',
    metaKey: false,
    ctrlKey: false,
    altKey: true,
    shiftKey: false,
    ...over,
  })

  it('matches ⌘⌥↩ on macOS and Ctrl+Alt+Enter elsewhere', () => {
    expect(isRunShortcut(chord({ metaKey: true }))).toBe(true)
    expect(isRunShortcut(chord({ ctrlKey: true }))).toBe(true)
  })

  it('leaves ⌘R to the browser', () => {
    expect(isRunShortcut(chord({ key: 'r', metaKey: true, altKey: false }))).toBe(false)
    expect(isRunShortcut(chord({ key: 'r', ctrlKey: true, altKey: false }))).toBe(false)
  })

  it('needs both the modifier and Alt, and no Shift', () => {
    expect(isRunShortcut(chord({}))).toBe(false)
    expect(isRunShortcut(chord({ metaKey: true, altKey: false }))).toBe(false)
    expect(isRunShortcut(chord({ metaKey: true, shiftKey: true }))).toBe(false)
  })
})

describe('the Run shortcut in the automation editor', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listCanvases.mockResolvedValue([{ id: 'c1', name: 'Main Canvas' }])
    mocks.integrations.mockResolvedValue({})
    mocks.listRuns.mockResolvedValue([])
    mocks.canvasTeam.mockResolvedValue([])
    mocks.runAutomation.mockResolvedValue(sampleRun())
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  async function renderEditor(auto: Automation = sampleAutomation()) {
    mocks.getAutomation.mockResolvedValue(auto)
    await act(async () => {
      root.render(
        <TooltipProvider>
          <AutomationEditor automationId={auto.id} />
        </TooltipProvider>,
      )
    })
    // flush pending microtasks for api.getAutomation
    await act(async () => {
      await Promise.resolve()
    })
  }

  function dispatchKeydown(over: Partial<KeyboardEventInit> = {}, target: EventTarget = window): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      metaKey: true,
      altKey: true,
      ...over,
    })
    target.dispatchEvent(event)
    return event
  }

  it('drops a resolved watch warning on refresh without losing older runs', async () => {
    vi.useFakeTimers()
    try {
      const warning = sampleRun({
        id: 'watch:auto-1',
        status: 'failed',
        failure: 'reconnect',
        error: 'Reconnect PostHog to resume page readings.',
      })
      const history = Array.from({ length: 22 }, (_, i) =>
        sampleRun({ id: `run-${i}`, startedAt: warning.startedAt - (i + 1) * 1000, summary: `Result ${i}` }),
      )
      mocks.listRuns
        .mockResolvedValueOnce([warning, ...history.slice(0, 19)])
        .mockResolvedValueOnce(history.slice(19))
        .mockResolvedValueOnce(history.slice(0, 20))
      await renderEditor(sampleAutomation({ lastRun: warning }))
      const older = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Show older',
      )
      await act(async () => older!.click())
      expect(container.textContent).toContain('Result 21')
      expect(container.textContent).toContain(warning.error)

      await act(() => vi.advanceTimersByTimeAsync(5000))
      expect(mocks.listRuns).toHaveBeenCalledTimes(3)
      expect(container.textContent).not.toContain(warning.error)
      expect(container.textContent).toContain('Result 21')
      expect(container.textContent?.match(/Result 19/g)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('runs the automation on the shortcut', async () => {
    await renderEditor()
    expect(mocks.runAutomation).not.toHaveBeenCalled()

    await act(async () => {
      dispatchKeydown({ metaKey: true })
    })

    expect(mocks.runAutomation).toHaveBeenCalledTimes(1)
    expect(mocks.runAutomation).toHaveBeenCalledWith('auto-1')
    expect(mocks.capture).toHaveBeenCalledWith('automation_run_now', { status: 'ok' })
  })

  it('runs from inside a text field without typing into it', async () => {
    await renderEditor()
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')
    expect(textarea).not.toBeNull()
    textarea!.focus()

    let event: KeyboardEvent
    await act(async () => {
      event = dispatchKeydown({ metaKey: true }, textarea!)
    })

    expect(event!.defaultPrevented).toBe(true)
    expect(mocks.runAutomation).toHaveBeenCalledTimes(1)
  })

  it('ignores the shortcut while the automation is off', async () => {
    // Disabled automation: enabled = false
    const disabledAuto = sampleAutomation({ enabled: false })
    await renderEditor(disabledAuto)

    await act(async () => {
      dispatchKeydown({ metaKey: true })
    })

    expect(mocks.runAutomation).not.toHaveBeenCalled()
  })

  it('ignores a held shortcut repeating', async () => {
    await renderEditor()

    // Key repeat event when user holds down the shortcut keys
    await act(async () => {
      dispatchKeydown({ metaKey: true, repeat: true })
    })

    expect(mocks.runAutomation).not.toHaveBeenCalled()
  })

  it('starts nothing while a run is on its way, and runs again after it', async () => {
    let finishRun!: (value: AutomationRun) => void
    const pendingPromise = new Promise<AutomationRun>((resolve) => {
      finishRun = resolve
    })
    mocks.runAutomation.mockReturnValueOnce(pendingPromise)

    await renderEditor()

    // Trigger run
    await act(async () => {
      dispatchKeydown({ metaKey: true })
    })
    expect(mocks.runAutomation).toHaveBeenCalledTimes(1)

    // Second press while first is still pending (busy/running)
    await act(async () => {
      dispatchKeydown({ metaKey: true })
    })
    expect(mocks.runAutomation).toHaveBeenCalledTimes(1)

    // Complete the first run
    await act(async () => {
      finishRun(sampleRun())
    })

    // Now that running has finished, pressing shortcut again triggers a new run
    mocks.runAutomation.mockResolvedValueOnce(sampleRun())
    await act(async () => {
      dispatchKeydown({ metaKey: true })
    })
    expect(mocks.runAutomation).toHaveBeenCalledTimes(2)
  })

  it('runs from the Run now button too', async () => {
    await renderEditor()

    const runBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Run now'),
    )
    expect(runBtn).not.toBeNull()
    expect(runBtn!.disabled).toBe(false)
    expect(runBtn!.getAttribute('title')).toContain(RUN_SHORTCUT_HINT)

    await act(async () => {
      runBtn!.click()
    })
    expect(mocks.runAutomation).toHaveBeenCalledTimes(1)
  })

  it('saves an unsaved draft before it runs', async () => {
    const auto = sampleAutomation()
    mocks.updateAutomation.mockImplementation(async (_id, patch) => ({
      ...auto,
      ...patch,
      updatedAt: Date.now(),
    }))

    await renderEditor(auto)

    const textarea = document.querySelector<HTMLTextAreaElement>('textarea')
    expect(textarea).not.toBeNull()

    // Modify prompt to make draft dirty using prototype setter for React controlled component
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(textarea, 'Updated prompt text')
      textarea!.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      dispatchKeydown({ metaKey: true }, textarea!)
    })

    // Should have saved the draft first, then run
    expect(mocks.updateAutomation).toHaveBeenCalledTimes(1)
    expect(mocks.runAutomation).toHaveBeenCalledTimes(1)
    expect(mocks.updateAutomation).toHaveBeenCalledBefore(mocks.runAutomation)
  })
})
