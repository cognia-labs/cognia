"use client"

/**
 * One copy of the engine's state for the whole Settings → UI Automation
 * section: the status strip stays mounted above whichever panel is open, and
 * both have to show the same thing.
 *
 * A panel sends only the fields it changed. The host merges them, so a save
 * from an older view cannot bring back what another panel, another device or
 * the emergency stop has changed since.
 *
 * The master switch is not a setting: enabling is the operator's deliberate
 * resume and ends an emergency stop, which a settings save must never do.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  desktop,
  type AutomationHaltStatus,
  type AutomationSettings,
  type AutomationSettingsPatch,
} from "@/lib/automation/client"
import { applySettingsPatch } from "@/lib/automation/settings-patch"
import { isTauri, transport } from "@/lib/tauri"

/** Rust's `kill_switch::KILL_SWITCH_EVENT`: the tray, hotkey and IPC triggers all emit it. */
export const KILL_SWITCH_EVENT = "automation:kill-switch"
/** Input that was still being delivered at the stop has ended. */
const EXECUTION_SETTLED_EVENT = "automation:execution-settled"
/** The display and the recorder end without an event of their own. */
const HALT_POLL_MS = 500

export interface AutomationSettingsValue {
  /** `null` until the first read lands, and always off the desktop shell. */
  settings: AutomationSettings | null
  loading: boolean
  /** Last read failure, for panels that render instead of a skeleton. */
  loadError: string | null
  saving: boolean
  killSwitchEngaged: boolean
  /** What a stopped engine still holds. `null` while it runs or is unknown. */
  halt: AutomationHaltStatus | null
  /** Change the named fields. Resolves once the host's answer is on screen. */
  update: (patch: AutomationSettingsPatch) => Promise<void>
  setEnabled: (enabled: boolean) => Promise<void>
  engageKillSwitch: () => Promise<void>
  refresh: () => Promise<void>
}

const AutomationSettingsContext = createContext<AutomationSettingsValue | null>(null)

interface HostState {
  settings: AutomationSettings
  killSwitchEngaged: boolean
  halt: AutomationHaltStatus
}

/** Still holding input, the screen or a recording after being switched off. */
export function isHaltSettled(halt: AutomationHaltStatus): boolean {
  return halt.inputSettled && !halt.displayActive && !halt.recording
}

export function AutomationSettingsProvider({ children }: { children: ReactNode }) {
  const t = useTranslations("automation.feedback")
  const desktopShell = isTauri()
  const [host, setHost] = useState<HostState | null>(null)
  /** Changes the host has not confirmed yet, oldest first. */
  const [patches, setPatches] = useState<AutomationSettingsPatch[]>([])
  const [loading, setLoading] = useState(desktopShell)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  const latestReadRef = useRef<{ done: Promise<void> } | null>(null)
  const mountedRef = useRef(true)

  /**
   * Only the read that started last is shown. An answer that was on its way
   * while automation was stopped would otherwise put "running" back. A read
   * that was overtaken resolves with the one that overtook it.
   */
  const refresh = useCallback((): Promise<void> => {
    if (!isTauri()) return Promise.resolve()
    const read = { done: Promise.resolve() }
    latestReadRef.current = read
    read.done = (async () => {
      let apply: () => void
      try {
        const [settings, killSwitchEngaged, halt] = await Promise.all([
          desktop.settingsGet(),
          desktop.killSwitchEngaged(),
          desktop.haltStatus(),
        ])
        apply = () => {
          setHost({ settings, killSwitchEngaged, halt })
          setLoadError(null)
        }
      } catch (err) {
        apply = () => setLoadError(err instanceof Error ? err.message : String(err))
      }
      if (latestReadRef.current !== read) return latestReadRef.current?.done
      if (!mountedRef.current) return
      apply()
      setLoading(false)
    })()
    return read.done
  }, [])

  useEffect(() => {
    mountedRef.current = true
    if (!isTauri()) return
    // Deferred like the audit counters: a synchronous refresh() in the effect
    // body sets state during the commit and trips react-hooks/set-state-in-effect.
    const initial = window.setTimeout(() => void refresh(), 0)
    // The tray item, the global hotkey and a paired device stop automation
    // without this window knowing.
    const unlisten = [KILL_SWITCH_EVENT, EXECUTION_SETTLED_EVENT].map((event) =>
      transport.subscribe(event, () => void refresh())
    )
    return () => {
      mountedRef.current = false
      window.clearTimeout(initial)
      for (const stop of unlisten) stop()
    }
  }, [refresh])

  const stopping =
    host !== null && (!host.settings.enabled || host.killSwitchEngaged) && !isHaltSettled(host.halt)
  useEffect(() => {
    if (!stopping) return
    const timer = window.setInterval(() => void refresh(), HALT_POLL_MS)
    return () => window.clearInterval(timer)
  }, [stopping, refresh])

  /** A change that is in force but not on disk ends with the next restart. */
  const reportUnsaved = useCallback(
    (saveError: string | undefined) => {
      if (saveError) toast.warning(t("notSaved"), { description: saveError })
    },
    [t]
  )

  const update = useCallback(
    async (patch: AutomationSettingsPatch) => {
      // Shown at once, so a segmented control does not lag a round trip behind
      // the click, and until a read that started after the save has landed.
      setPatches((pending) => [...pending, patch])
      const send = queueRef.current.then(() => desktop.settingsSet(patch))
      // One at a time, so the last click on one control is also the last write.
      queueRef.current = send.catch(() => {})
      try {
        reportUnsaved((await send).saveError)
      } catch (err) {
        toast.error(t("saveFailed"), {
          description: err instanceof Error ? err.message : String(err),
        })
      }
      await refresh()
      if (mountedRef.current) setPatches((pending) => pending.filter((entry) => entry !== patch))
    },
    [refresh, reportUnsaved, t]
  )

  const haltsSeen = host?.halt.halts
  const setEnabled = useCallback(
    async (enabled: boolean) => {
      setSwitching(true)
      try {
        const change = await desktop.setEnabled(enabled, enabled ? haltsSeen : undefined)
        if (change.settings.enabled !== enabled) toast.warning(t("stoppedMeanwhile"))
        else toast.success(enabled ? t("engineEnabled") : t("engineDisabled"))
        reportUnsaved(change.saveError)
      } catch (err) {
        toast.error(t("saveFailed"), {
          description: err instanceof Error ? err.message : String(err),
        })
      } finally {
        await refresh()
        if (mountedRef.current) setSwitching(false)
      }
    },
    [haltsSeen, refresh, reportUnsaved, t]
  )

  const engageKillSwitch = useCallback(async () => {
    try {
      await desktop.killSwitch()
      toast.warning(t("killSwitchEngaged"))
    } catch (err) {
      toast.error(t("killSwitchFailed"), {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      await refresh()
    }
  }, [refresh, t])

  const value = useMemo<AutomationSettingsValue>(
    () => ({
      settings: host && patches.reduce(applySettingsPatch, host.settings),
      loading,
      loadError,
      saving: patches.length > 0 || switching,
      killSwitchEngaged: host?.killSwitchEngaged ?? false,
      halt: host && (!host.settings.enabled || host.killSwitchEngaged) ? host.halt : null,
      update,
      setEnabled,
      engageKillSwitch,
      refresh,
    }),
    [host, patches, loading, loadError, switching, update, setEnabled, engageKillSwitch, refresh]
  )

  return (
    <AutomationSettingsContext.Provider value={value}>
      {children}
    </AutomationSettingsContext.Provider>
  )
}

export function useAutomationSettings(): AutomationSettingsValue {
  const value = useContext(AutomationSettingsContext)
  if (!value) {
    throw new Error("useAutomationSettings must be used inside <AutomationSettingsProvider>")
  }
  return value
}
