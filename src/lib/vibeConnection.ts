import { desktopSetupLink, desktopSetupTarget, parseDesktopSetup } from './desktopSetup'

export const VIBE_SETUP_PATH = '/desktop/connect/vibe'

type VibeBridge = {
  __DOOP_VIBE_SETUP__?: boolean
  __TAURI__?: { core?: { invoke: (command: string) => Promise<void> } }
}

const bridge = globalThis as VibeBridge
export const canAddToVibe = () => bridge.__DOOP_VIBE_SETUP__ === true && !!bridge.__TAURI__?.core

export async function addToVibe(): Promise<void> {
  if (!canAddToVibe()) throw new Error('Update Doop Desktop to add Vibe directly, or use the manual setup below.')
  // The native command derives /mcp from its own webview. Neither a website
  // handoff nor an IPC argument can select another server or a local command.
  await bridge.__TAURI__!.core!.invoke('vibe_add_mcp')
}

export const vibeDesktopLink = (origin: string, canvasId?: string) => desktopSetupLink('vibe', origin, canvasId)
export const vibeSetupTarget = (link: string) => desktopSetupTarget('vibe', link)
export const parseVibeSetup = parseDesktopSetup
