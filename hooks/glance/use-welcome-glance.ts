"use client"

/**
 * Everything the desktop's rich welcome overview renders from (ADR-0270
 * amendment A3): its own layout, one snapshot built for it, which modules
 * speak right now, the summary after the date, and how a module's request or
 * click runs in the main window.
 *
 * The desktop shell holds one instance and hands its parts to the welcome; the
 * overview registers itself while mounted, so nothing is built while the
 * welcome is minimal, a conversation is open or the window is hidden. Requests
 * run through the executor the tray shares (`lib/glance/desktop-requests.ts`);
 * layout requests edit `AppSettings.welcomeGlanceLayout`, which has no width,
 * height or delegate bar.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { GlanceContextValue } from "@/components/glance/glance-context"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import {
  executeDesktopGlanceRequest,
  type GlanceLayoutRequest,
} from "@/lib/glance/desktop-requests"
import {
  GLANCE_HOME_MODULES,
  homeSourceConfig,
  normalizeGlanceHomeSettings,
} from "@/lib/glance/home-layout"
import { homeFleetSummary, speaksOnHome, type HomeFleetSummary } from "@/lib/glance/home-view"
import { hideEntry, withEditedHomeEntries, withHomePreset } from "@/lib/glance/layout-edit"
import { normalizeGlanceMobileSettings } from "@/lib/glance/mobile-layout"
import { normalizeGlancePanelSettings } from "@/lib/glance/presets"
import type { GlanceRequestBody } from "@/lib/glance/requests"
import {
  GLANCE_SNAPSHOT_VERSION,
  type GlancePluginCatalogEntry,
  type GlanceSnapshotV1,
} from "@/lib/glance/snapshot"
import { isTauri } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings"
import {
  isPluginEntryId,
  type GlanceHomeSettings,
  type GlanceLayoutEntry,
} from "@cognia/plugin-contract/types/glance/layout"

import { useGlanceSources } from "./use-glance-sources"

export interface UseWelcomeGlanceResult {
  settings: GlanceHomeSettings
  glance: GlanceContextValue
  /** What the grid draws: the visible entries the welcome offers that speak now, in order. */
  entries: readonly GlanceLayoutEntry[]
  /** The summary after the date, or null with nothing to report. */
  summary: HomeFleetSummary | null
  /** The fleet card is in the grid, so the summary can bring it into view. */
  fleetShown: boolean
  /** The plugin modules the editor can offer. */
  pluginCatalog: readonly GlancePluginCatalogEntry[]
  /** The tray's entries, for "copy the tray's layout"; null where there is no tray. */
  trayEntries: readonly GlanceLayoutEntry[] | null
  /** The phone's entries once a phone has saved a layout (it syncs here); else null. */
  phoneEntries: readonly GlanceLayoutEntry[] | null
  /** Persist a new layout. Resolves to null or a `glance.errors.*` key. */
  save: (next: GlanceHomeSettings) => Promise<string | null>
  /** The overview calls this while it is mounted. Returns the unregister. */
  register: () => () => void
}

const NO_SHORTCUTS: readonly string[] = []
const NO_PLUGINS: readonly GlancePluginCatalogEntry[] = []

/** The stored welcome layout, read now (not from a render's closure). */
function currentLayout(): GlanceHomeSettings {
  return normalizeGlanceHomeSettings(useSettingsStore.getState().settings?.welcomeGlanceLayout)
}

async function saveLayout(next: GlanceHomeSettings): Promise<string | null> {
  try {
    await useSettingsStore.getState().save({ welcomeGlanceLayout: next })
    return null
  } catch {
    return "errors.requestFailed"
  }
}

/** A layout request against the welcome's own layout. */
function applyWelcomeLayout(request: GlanceLayoutRequest): Promise<string | null> {
  const current = currentLayout()
  switch (request.kind) {
    case "set-scope":
      return saveLayout({ ...current, scope: request.scope })
    case "set-usage-scope":
      return saveLayout({
        ...current,
        options: { ...current.options, usage: { ...current.options.usage, scope: request.scope } },
      })
    case "set-show-spend":
      return saveLayout({
        ...current,
        options: {
          ...current.options,
          usage: { ...current.options.usage, showSpend: request.showSpend },
        },
      })
    case "set-activity-range":
      return saveLayout({
        ...current,
        options: { ...current.options, activity: { range: request.range } },
      })
    case "set-layout":
      return saveLayout(withEditedHomeEntries(current, request.entries))
    case "apply-preset":
      return saveLayout(withHomePreset(current, request.preset))
    case "hide-module":
      return saveLayout(withEditedHomeEntries(current, hideEntry(current.entries, request.id)))
    // The tray panel's own geometry and delegate bar: the welcome has neither.
    case "set-max-height":
    case "set-width":
    case "set-delegate-visible":
      return Promise.resolve("errors.requestFailed")
  }
}

export function useWelcomeGlance(): UseWelcomeGlanceResult {
  const router = useRouter()
  const stored = useSettingsStore((s) => s.settings?.welcomeGlanceLayout)
  const storedTray = useSettingsStore((s) => s.settings?.trayPanelLayout)
  const storedPhone = useSettingsStore((s) => s.settings?.mobileGlanceLayout)
  const settings = useMemo(() => normalizeGlanceHomeSettings(stored), [stored])

  const [mounts, setMounts] = useState(0)
  const register = useCallback(() => {
    setMounts((n) => n + 1)
    return () => setMounts((n) => n - 1)
  }, [])
  const hidden = useDocumentHidden()
  const active = mounts > 0 && !hidden

  const config = useMemo(() => homeSourceConfig(settings), [settings])
  const sources = useGlanceSources(active, { config, platform: "desktop" })
  const { body, quota, refreshUsage } = sources

  const snapshot = useMemo<GlanceSnapshotV1>(
    () => ({ version: GLANCE_SNAPSHOT_VERSION, epoch: 0, revision: 0, ...body }),
    [body]
  )

  const navigate = useCallback((href: string) => router.push(href), [router])
  const send = useCallback(
    (request: GlanceRequestBody) =>
      executeDesktopGlanceRequest(request, {
        quota,
        refreshUsage,
        usageScope: () => currentLayout().options.usage.scope,
        applyLayout: applyWelcomeLayout,
        navigate,
      }),
    [quota, refreshUsage, navigate]
  )
  // A route that fails says so: the welcome has no failure line of its own,
  // unlike the tray, and a click that does nothing reads as a broken button.
  // The translator is read when the failure arrives, not captured: its
  // identity is not guaranteed stable, and the context must stay so.
  const tGlance = useTranslations("glance")
  const tGlanceRef = useRef(tGlance)
  useEffect(() => {
    tGlanceRef.current = tGlance
  }, [tGlance])
  const route = useCallback(
    (request: GlanceRequestBody) => {
      void send(request).then((errorKey) => {
        if (errorKey) toast.error(tGlanceRef.current(errorKey))
      })
    },
    [send]
  )

  const glance = useMemo<GlanceContextValue>(
    () => ({
      snapshot,
      platform: "desktop",
      // A grid cell is about as wide as the tray at its standard width.
      width: "standard",
      now: body.generatedAt,
      send,
      route,
    }),
    [snapshot, body.generatedAt, send, route]
  )

  const entries = useMemo(
    () =>
      settings.entries.filter(
        (entry) =>
          !entry.hidden &&
          (isPluginEntryId(entry.id) || GLANCE_HOME_MODULES.includes(entry.id)) &&
          speaksOnHome(entry, snapshot, NO_SHORTCUTS, null)
      ),
    [settings.entries, snapshot]
  )
  const summary = useMemo(() => homeFleetSummary(snapshot.fleet), [snapshot.fleet])
  const fleetShown = entries.some((entry) => entry.id === "fleet")

  // The tray exists only in the desktop app; there its layout is what the tray
  // shows, stored or default. The phone's counts once a phone has saved one.
  const trayEntries = useMemo(
    () => (isTauri() ? normalizeGlancePanelSettings(storedTray).entries : null),
    [storedTray]
  )
  const phoneEntries = useMemo(
    () => (storedPhone ? normalizeGlanceMobileSettings(storedPhone).entries : null),
    [storedPhone]
  )

  const pluginCatalog = snapshot.plugins?.catalog ?? NO_PLUGINS
  // One stable object while nothing changed: the shell hands it down through
  // the chat panes.
  return useMemo(
    () => ({
      settings,
      glance,
      entries,
      summary,
      fleetShown,
      pluginCatalog,
      trayEntries,
      phoneEntries,
      save: saveLayout,
      register,
    }),
    [
      settings,
      glance,
      entries,
      summary,
      fleetShown,
      pluginCatalog,
      trayEntries,
      phoneEntries,
      register,
    ]
  )
}
