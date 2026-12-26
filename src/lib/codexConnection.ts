import { desktopSetupLink, desktopSetupTarget, parseDesktopSetup } from './desktopSetup'

export const CODEX_SETUP_PATH = '/desktop/connect/codex'

type CodexBridge = {
  __DOOP_CODEX_SETUP__?: boolean
  __TAURI__?: { core?: { invoke: (command: string) => Promise<void> } }
}

const bridge = globalThis as CodexBridge
export const canAddToCodex = () => bridge.__DOOP_CODEX_SETUP__ === true && !!bridge.__TAURI__?.core

export async function addToCodex(): Promise<void> {
  if (!canAddToCodex()) throw new Error('Update Doop Desktop to add Codex directly, or use the manual setup below.')
  // The native command derives /mcp from its own webview. Neither a website
  // handoff nor an IPC argument can select another server or a local command.
  await bridge.__TAURI__!.core!.invoke('codex_add_mcp')
}

export const codexDesktopLink = (origin: string, canvasId?: string) => desktopSetupLink('codex', origin, canvasId)
export const codexSetupTarget = (link: string) => desktopSetupTarget('codex', link)
export const parseCodexSetup = parseDesktopSetup
