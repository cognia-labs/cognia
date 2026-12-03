"use client"

import { loggers } from "@cognia/logging"

import { isNativeMobile } from "@/lib/platform/detect"

import { asNonThenable } from "./_shared"
import { subscribeResume, type Unsubscribe } from "./app"

const log = loggers.shell

/**
 * The app-local `CogniaPrivacy` plugin (Android `CogniaPrivacyPlugin.java`,
 * iOS `CogniaPrivacy.swift`): keep a screen that shows a secret out of
 * screenshots and the app switcher.
 *
 * - Android sets `FLAG_SECURE` on the activity window while sensitive: the
 *   system refuses screenshots and screen recordings and shows the recents
 *   thumbnail blank.
 * - iOS cannot refuse a screenshot. While sensitive, it covers the window
 *   when the app resigns active, so the app switcher snapshot shows the cover
 *   instead of the secret, and removes the cover when the app is active again.
 *
 * **Deliberately inert off the phone app.** The browser and the Tauri desktop
 * have no such plugin: every call there is a no-op and reports `supported:
 * false`. Settings → Security says so (`sensitiveScreens.inert`), and
 * `privacy-screen.test.ts` pins it.
 */
interface PrivacyPlugin {
  setSensitive(options: { on: boolean }): Promise<unknown>
}

export type PrivacyLoader = () => Promise<PrivacyPlugin>

const defaultLoader: PrivacyLoader = async () => {
  // App-local plugin without an npm package or web shim: registerNativePlugins
  // creates its proxy from the native PluginHeaders.
  const plugin = (
    globalThis as unknown as { Capacitor?: { Plugins?: { CogniaPrivacy?: PrivacyPlugin } } }
  ).Capacitor?.Plugins?.CogniaPrivacy
  if (!plugin) throw new Error("CogniaPrivacy is unavailable")
  return asNonThenable(plugin)
}

/** What the protection does on this device, for the settings row. */
export type SensitiveScreenProtection = "android" | "ios" | "none"

export function sensitiveScreenProtection(): SensitiveScreenProtection {
  if (!isNativeMobile()) return "none"
  const platform = (
    globalThis as { Capacitor?: { getPlatform?: () => string } }
  ).Capacitor?.getPlatform?.()
  return platform === "android" || platform === "ios" ? platform : "none"
}

export interface SensitiveScreenControllerDeps {
  /** Whether this runtime has the native plugin at all. */
  supported: () => boolean
  loader: PrivacyLoader
  /** Resend the current state when the app comes back to the foreground. */
  subscribeResume: (handler: () => void) => Promise<Unsubscribe>
}

export interface SensitiveScreenController {
  /**
   * Mark one sensitive screen as shown. The window is sensitive while at
   * least one is; call the returned function (idempotent) when it goes away.
   */
  acquire(): () => void
  /** Number of sensitive screens shown now. */
  readonly count: number
  /** Resolves once every native call scheduled so far has settled. */
  settled(): Promise<void>
}

/**
 * One reference count for the whole app. Native calls run one at a time and
 * each sends the state wanted when it runs, so quick mount/unmount sequences
 * end in the state the screens ask for, never in the order the calls resolved.
 * A call that fails leaves the native state unknown, which the next change or
 * the next resume sends again.
 */
export function createSensitiveScreenController(
  deps: SensitiveScreenControllerDeps
): SensitiveScreenController {
  let count = 0
  /** What native last confirmed; `undefined` when unknown. */
  let applied: boolean | undefined = false
  let queue: Promise<void> = Promise.resolve()
  let resumeHooked = false

  const sync = (force: boolean) => {
    queue = queue.then(async () => {
      const wanted = count > 0
      if (!force && applied === wanted) return
      try {
        const plugin = await deps.loader()
        await plugin.setSensitive({ on: wanted })
        applied = wanted
      } catch (error) {
        applied = undefined
        log.warn("sensitive screen: native protection could not be updated", {
          wanted,
          error: String(error),
        })
      }
    })
  }

  const hookResume = () => {
    if (resumeHooked) return
    resumeHooked = true
    void deps
      .subscribeResume(() => sync(true))
      .catch(() => {
        resumeHooked = false
      })
  }

  return {
    acquire() {
      if (!deps.supported()) return () => {}
      hookResume()
      count += 1
      sync(false)
      let released = false
      return () => {
        if (released) return
        released = true
        count -= 1
        sync(false)
      }
    },
    get count() {
      return count
    },
    settled: () => queue,
  }
}

export const sensitiveScreen = createSensitiveScreenController({
  supported: isNativeMobile,
  loader: defaultLoader,
  subscribeResume: (handler) => subscribeResume(handler),
})
