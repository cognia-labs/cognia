import { APP_VERSION } from "@/lib/app-version"
import { WINDOW_LABELS } from "@/lib/native/utils"
import { ensureBootCapability, getBootProfile } from "@/lib/boot/capabilities"
import {
  capturePluginRuntimeOwner,
  getPluginRuntimeAccountId,
} from "@/lib/plugin/security/account-runtime-gate"
import { unlessAborted } from "@/lib/utils/abort"
import type { PluginRuntimeProfile } from "@cognia/plugin-contract/types/plugin/index"

import type { PluginManagerConfig } from "./manager"

export async function ensurePluginRuntimeReady(options?: {
  requestBeforeUnlock?: boolean
}): Promise<void> {
  if (typeof window === "undefined") return
  const owner = capturePluginRuntimeOwner()
  try {
    owner.signal.throwIfAborted()
    if (
      !getPluginRuntimeAccountId() &&
      !(options?.requestBeforeUnlock && getBootProfile() === "main")
    )
      return
    await unlessAborted(ensureBootCapability("plugin-runtime"), owner.signal)
    owner.signal.throwIfAborted()
  } finally {
    owner.dispose()
  }
}

/**
 * Which runtime profile a shell boots the plugin manager as.
 *
 * Exported on its own because the UI has to answer the same question: a
 * compatibility badge that disagreed with the profile the manager is actually
 * running would be worse than no badge. `resolvePluginRuntimeBootstrap` below
 * is the only other caller, so the rule exists once.
 *
 * Capacitor mobile is a browser-class WebView without the Tauri bridge. It
 * boots the `mobile` profile so desktop-native built-ins stay
 * discovered-but-inert; plain web (and the Node CLI) stays `browser`.
 */
export function pluginRuntimeProfileFor(shell: {
  isTauri: boolean
  isMobile?: boolean
}): PluginRuntimeProfile {
  if (shell.isTauri) return "tauri"
  return shell.isMobile ? "mobile" : "browser"
}

export interface ResolvePluginRuntimeBootstrapOptions {
  isTauri: boolean
  /**
   * True when running inside the Capacitor mobile (WebView) shell. Mutually
   * exclusive with `isTauri` (Tauri wins if both were somehow set). Selects the
   * `mobile` runtime profile so the manager loads only mobile-supported
   * built-ins instead of treating the WebView as a desktop browser.
   */
  isMobile?: boolean
  windowLabel: string | null
  pluginDirectory?: string
}

type PluginBootstrapResolution =
  | {
      shouldInitialize: true
      config: PluginManagerConfig
    }
  | {
      shouldInitialize: false
      reason: "non-main-window" | "missing-plugin-directory"
    }

export function resolvePluginRuntimeBootstrap(
  options: ResolvePluginRuntimeBootstrapOptions
): PluginBootstrapResolution {
  if (!options.isTauri) {
    return {
      shouldInitialize: true,
      config: {
        hostVersion: APP_VERSION,
        runtimeProfile: pluginRuntimeProfileFor(options),
        pluginDirectory: "",
        enablePython: false,
        lifecycleFeatures: {
          ledgerV2: true,
          runtimeServices: true,
          scopedRealms: true,
        },
      },
    }
  }

  if (options.windowLabel && options.windowLabel !== WINDOW_LABELS.MAIN) {
    return {
      shouldInitialize: false,
      reason: "non-main-window",
    }
  }

  if (!options.pluginDirectory) {
    return {
      shouldInitialize: false,
      reason: "missing-plugin-directory",
    }
  }

  return {
    shouldInitialize: true,
    config: {
      hostVersion: APP_VERSION,
      runtimeProfile: "tauri",
      pluginDirectory: options.pluginDirectory,
      enablePython: true,
      lifecycleFeatures: {
        ledgerV2: true,
        runtimeServices: true,
        scopedRealms: true,
      },
    },
  }
}
