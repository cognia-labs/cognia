// App-wide mount point for the pet. Reads the pet settings, gates the whole
// subsystem on `enabled`, wires the event bus, lazily ensures the profile
// exists (resolving / persisting the deterministic account seed), owns the
// independent desktop window's lifecycle. The main window hosts the controller
// without rendering a pet widget. Mounted once by the app runtime.

"use client"

import { useEffect, useMemo, useRef } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { petSettingsView, usePetSettingsView } from "@/lib/pet/settings"
import { saveInstallUuid } from "@/stores/settings/view"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
} from "@cognia/plugin-contract/types/pet/index"
import { usePetEventBus } from "@/hooks/pet/use-pet-event-bus"
import { useActiveCharacterId } from "@/hooks/pet/use-active-character-id"
import { useActivityTracker } from "@/hooks/pet/use-activity-tracker"
import { usePetCareAlert } from "@/hooks/pet/use-pet-care-alert"
import { usePetInteractionRefusal } from "@/hooks/pet/use-pet-interaction-refusal"
import { ensurePetAccountId } from "@/lib/pet/bones/account-id"
import { ensurePetProfile } from "@/lib/pet/runtime/init-pet"
import { registerPetCommands } from "@/lib/pet/commands"
import { notifyPetInteractionUnavailable } from "@/lib/pet/access/notify-unavailable"
import { getWindowRole } from "@/lib/platform/window-role"
import { isPetAvailable } from "@/lib/pet/access/availability"
import { overlayWindowSize } from "@/lib/pet/overlay-geometry"
import {
  closePetWindow,
  destroyPetWindow,
  isPetWindowOpen,
  onPetNativeStateChanged,
  openPetWindow,
  setPetClickThrough,
  setPetWindowSize,
} from "@/lib/tauri/pet-window"
import { isTauri } from "@/lib/platform/detect"
import { usePlatform } from "@/hooks/use-platform"
import { startMainPetBridge } from "@/lib/pet/events/cross-window-bridge"
import { onPetConsoleRequest, onPetResetCompleted } from "@/lib/pet/console-request"
import { petConsoleHref } from "@/lib/pet/console-tabs"
import type { AttentionItem } from "@/lib/attention/types"
import type { PetTaskTarget } from "@/lib/pet/tasks/task-list"
import { startPetSettingsFollower, updatePetSettings } from "@/lib/pet/settings-sync"
import { PetMainRuntime } from "./pet-main-runtime"

// Set whenever an account lock or database switch tears down the native pet
// overlay (F54). The next hydrated PetMount reconciles its account's settings
// against any lingering native window instead of assuming a steady-off summon.
let accountCutoverPending = false

/** @internal Reset module cutover state between unit tests. */
export function __resetPetMountAccountCutoverForTesting(): void {
  accountCutoverPending = false
}

export function PetMount() {
  const t = useTranslations("pet")
  const settings = usePetSettingsView((s) => s)
  const pet = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const enabled = pet.enabled
  const activeCharacterId = useActiveCharacterId()

  // Resolve the window role once: the shared root layout mounts PetMount in
  // every webview, but the controller (event bus + XP awards)
  // must live only in the main window. The whole decision (window role, host,
  // and the user's setting) belongs to `resolvePetAvailability`, so the command
  // registry, the agent tools, and the access gate answer it exactly the way
  // this mount does. Getting it wrong in a secondary window double-awards XP.
  const role = useMemo(() => getWindowRole(), [])
  const platform = usePlatform()

  const petEnabled = isPetAvailable({ enabled, role, platform })
  // The main desktop window, where the global-hotkey to command dispatch
  // lives. Structurally allowed here and running under Tauri, but deliberately
  // independent of `enabled`: a chord the user bound to the toggle-window
  // command must still summon the pet when it is currently off, so
  // this asks the predicate with the setting held on.
  const isMainDesktopWindow = isPetAvailable({ enabled: true, role, platform }) && isTauri()
  const desktopPet = pet.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY

  // The overlay and popup write pet settings from their own webviews (the
  // resting position, click-through); follow those writes so this window's
  // copy, and everything it persists next, never reverts them.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return startPetSettingsFollower()
  }, [isMainDesktopWindow])

  usePetEventBus(petEnabled, pet.twinAwareness)
  // User-activity signal (Smart-Moving): feeds the proactive idle trigger and
  // pings the overlay's wander gate over the bridge (throttled).
  useActivityTracker(petEnabled)
  // Gentle care notification when the pet first becomes unwell (main window only).
  usePetCareAlert(petEnabled)
  // Turns a refused interaction into a bubble so a cooldown is legible instead
  // of looking like a dead button or a dead hotkey.
  usePetInteractionRefusal(petEnabled)

  useEffect(() => {
    if (!petEnabled || !settings) return
    let cancelled = false
    const seedEgg = async () => {
      try {
        const accountId = await ensurePetAccountId(settings, saveInstallUuid)
        if (cancelled) return
        await ensurePetProfile(accountId)
      } catch (error) {
        if (!cancelled) console.warn("Pet profile initialization failed", error)
      }
    }
    void seedEgg()
    // Re-seed a fresh egg after a normal reset even when settings stay stable
    // and the route does not remount (F21).
    const offReset = onPetResetCompleted(() => {
      if (!cancelled) void seedEgg()
    })
    return () => {
      cancelled = true
      offReset()
    }
  }, [petEnabled, settings])

  // Main window owns the cross-window bridge: it broadcasts the controller's
  // visual-state/bubble/one-shots and replays overlay interactions (including
  // the popup's "open the pet console at a tab" request — routed here because
  // only this window has the app router). Pointless on the web (single
  // browsing context), so gate on Tauri.
  const router = useRouter()

  // In-window requests to open the console. The popup's request already came
  // through the bridge below; this is the same destination for callers inside
  // the main window (the agent's pet_show, a command) that cannot hold the
  // router themselves. The shared availability gate limits this to Tauri.
  useEffect(() => {
    if (!petEnabled) return
    return onPetConsoleRequest(({ tab }) => router.push(petConsoleHref(tab)))
  }, [petEnabled, router])

  useEffect(() => {
    if (!petEnabled || !isTauri()) return
    // The place a task row or a resolved bubble names, opened exactly.
    const openPlace = (place: PetTaskTarget) => {
      switch (place.source) {
        case "chat": {
          const sessionId = place.sessionId
          void import("@/lib/chat/focus-session").then(
            ({ CHAT_ROUTE, focusSessionInItsWorkspace }) =>
              focusSessionInItsWorkspace(sessionId).then(() => router.push(CHAT_ROUTE))
          )
          return
        }
        case "run":
          router.push(`/agent-runs?run=${encodeURIComponent(place.runId)}`)
          return
        case "team":
          router.push(place.teamId ? `/squads?id=${encodeURIComponent(place.teamId)}` : "/squads")
          return
        case "fleet":
          router.push(
            place.sessionId
              ? `/agent-runs?fleet=${encodeURIComponent(place.sessionId)}`
              : "/agent-runs"
          )
          return
      }
    }
    const dispose = startMainPetBridge({
      onOpenConsole: (tab) => router.push(petConsoleHref(tab)),
      // A quick-menu task row opens its own place, never another pending item.
      onOpenTask: openPlace,
      // The popup's focus toggle: only this window can write the profile.
      onFocus: (request) => {
        void import("@/lib/pet/focus/set-focus")
          .then(({ endPetFocus, startPetFocus }) =>
            request.action === "start" ? startPetFocus(request.durationMs) : endPetFocus()
          )
          .catch((error) => console.warn("pet focus request failed", error))
      },
      onOpenAttention: (target) => {
        const navigate = (
          live: readonly AttentionItem[],
          focusFleetTerminal?: (agent: string, sessionId: string) => Promise<unknown>
        ) => {
          const matchesTarget = (item: AttentionItem): boolean => {
            if (target.attentionId && item.id === target.attentionId) return true
            if (item.source !== target.source) return false
            if (target.source === "chat" && target.sessionId) {
              return item.sessionId === target.sessionId
            }
            if (target.source === "run" && target.runId) return item.runId === target.runId
            if (target.source === "team" && target.teamId) return item.teamId === target.teamId
            if (target.source === "fleet" && target.sessionId) {
              return item.fleetSession?.sessionId === target.sessionId
            }
            return true
          }
          // Always resolve against the live actionable attention set so a stale
          // bubble click never opens an already-resolved approval (F34).
          const matched = live.find(matchesTarget) ?? live[0]
          if (live.length > 0 && matched) {
            if (matched.source === "chat" && matched.sessionId) {
              openPlace({ source: "chat", sessionId: matched.sessionId })
              return
            }
            if (matched.source === "run" && matched.runId) {
              openPlace({ source: "run", runId: matched.runId })
              return
            }
            if (matched.source === "team") {
              openPlace({ source: "team", ...(matched.teamId ? { teamId: matched.teamId } : {}) })
              return
            }
            if (matched.source === "fleet") {
              const fleetSession = matched.fleetSession
              const fleetSessionId = fleetSession?.sessionId ?? target.sessionId
              if (
                fleetSession &&
                matched.kind === "fleet-waiting" &&
                fleetSession.capabilities.focusTerminal &&
                focusFleetTerminal
              ) {
                void focusFleetTerminal(fleetSession.agent, fleetSession.sessionId).catch(
                  () => undefined
                )
              }
              router.push(
                fleetSessionId
                  ? `/agent-runs?fleet=${encodeURIComponent(fleetSessionId)}`
                  : "/agent-runs"
              )
              return
            }
          }
          // When a tracked attention item has already been resolved and nothing
          // else is pending, send the user to the pet journal rather than opening
          // a stale target (F34).
          if (live.length === 0 && target.attentionId) {
            router.push(petConsoleHref("journal"))
            return
          }
          if (target.source === "chat" && target.sessionId) {
            openPlace({ source: "chat", sessionId: target.sessionId })
            return
          }
          if (target.source === "run" && target.runId) {
            openPlace({ source: "run", runId: target.runId })
            return
          }
          if (target.source === "team") {
            openPlace({ source: "team", ...(target.teamId ? { teamId: target.teamId } : {}) })
            return
          }
          if (target.source === "fleet") {
            openPlace({
              source: "fleet",
              ...(target.sessionId ? { sessionId: target.sessionId } : {}),
            })
            return
          }
          router.push(petConsoleHref("journal"))
        }

        // Lazy-load attention-store / fleet so PetMount does not pull Tauri
        // transport modules into its static import graph.
        void Promise.all([
          import("@/lib/attention/attention-store").catch(() => null),
          import("@/lib/tauri/fleet").catch(() => null),
        ]).then(([attentionMod, fleetMod]) => {
          const live = attentionMod
            ? attentionMod.getAttentionSnapshot().filter((item) => !item.stale)
            : []
          navigate(live, fleetMod?.fleetFocusTerminal)
        })
      },
    })
    return dispose
  }, [petEnabled, router])

  // Every pet command (the window toggle and feed/play/pet/…) backs a global
  // hotkey or a tray entry, so all of them are registered on the main desktop
  // window regardless of `enabled`: an unregistered id behind a bound chord is
  // reserved at the OS level yet dispatches to nothing. The toggle summons the
  // pet (switching it on). The nurture handlers go through the access gate,
  // which refuses while the pet is off; that refusal becomes a notification,
  // since a chord usually fires with Cognia in the background and a disabled
  // pet has no widget to hold a bubble. Burst limiting stays silent, and the
  // controller's cooldown already answers repeat presses with its own bubble.
  // Titles are localized here (the tray's "All Commands" menu shows them), so a
  // locale switch re-registers with the new strings.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return registerPetCommands({
      windowTitle: t("commands.toggleWindow"),
      windowActionTitles: {
        "pet.open-popup": t("commands.openPopup"),
        "pet.toggle-click-through": t("commands.toggleClickThrough"),
        "pet.toggle-focus": t("commands.toggleFocus"),
        "pet.reset-position": t("commands.resetPosition"),
        "pet.move-up": t("commands.moveUp"),
        "pet.move-down": t("commands.moveDown"),
        "pet.move-left": t("commands.moveLeft"),
        "pet.move-right": t("commands.moveRight"),
      },
      titles: {
        "pet.feed": t("commands.feed"),
        "pet.play": t("commands.play"),
        "pet.pet": t("commands.pet"),
        "pet.sleep": t("commands.sleep"),
        "pet.clean": t("commands.clean"),
        "pet.treat": t("commands.treat"),
      },
      onRefused: (_kind, refusal) => {
        if (refusal.code !== "unavailable" || refusal.reason !== "disabled") return
        void notifyPetInteractionUnavailable({
          title: t("commands.unavailable.title"),
          body: t("commands.unavailable.body"),
        })
      },
    })
  }, [isMainDesktopWindow, t])

  // Reconcile persisted intent after a cold start. The native window is
  // process-local, so `desktopPet.enabled` can survive a restart while no
  // `pet` webview exists. Probe first and open ONLY when nothing is there:
  // `open_pet_window_claimed`'s existing-window branch reveals the panel and
  // emits `pet://resume`, so calling it unconditionally would re-raise the
  // overlay and restart its animation loops on every settings write. It also
  // ignores `opts.x`/`opts.y` (it re-derives placement from the window's own
  // position), so re-opening on a position change raises the pet without even
  // applying the change that triggered it — hence `position` is an input to
  // the FIRST open only and is deliberately not a dependency here.
  useEffect(() => {
    if (!isMainDesktopWindow || !petEnabled || !desktopPet.enabled) return
    let cancelled = false
    void isPetWindowOpen().then((open) => {
      if (cancelled || open) return
      void openPetWindow({
        ...overlayWindowSize(desktopPet.size),
        x: desktopPet.position?.x,
        y: desktopPet.position?.y,
        positionSpace: desktopPet.position?.space,
        clickThrough: desktopPet.clickThrough,
      })
    })
    return () => {
      cancelled = true
    }
    // `desktopPet.position` seeds the first open and must not re-trigger it —
    // see the note above this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    desktopPet.clickThrough,
    desktopPet.enabled,
    desktopPet.size,
    isMainDesktopWindow,
    petEnabled,
  ])

  // Size reaches an open overlay live through a native resize that keeps the
  // pet's feet where they stood and never reveals a hidden window. The first
  // render only records the size the window was opened (or will open) with.
  const appliedSizeRef = useRef(desktopPet.size)
  useEffect(() => {
    if (!isMainDesktopWindow || !petEnabled || !desktopPet.enabled) return
    if (appliedSizeRef.current === desktopPet.size) return
    appliedSizeRef.current = desktopPet.size
    let cancelled = false
    void isPetWindowOpen().then((open) => {
      if (cancelled || !open) return
      const { width, height } = overlayWindowSize(desktopPet.size)
      void setPetWindowSize(width, height)
    })
    return () => {
      cancelled = true
    }
  }, [desktopPet.enabled, desktopPet.size, isMainDesktopWindow, petEnabled])

  // Tear the overlay down when the pet is switched off by ANY route, not only
  // the two switches that call `destroyPetWindow` themselves: a settings
  // reset, a settings import, a sync from another device. Otherwise the
  // always-on-top sprite stayed on the desktop, frozen, with no controller
  // behind it. Transitions only (on → off), never a steady "off": a summon
  // switches `enabled` on before it opens the window and persists
  // `desktopPet.enabled` after, and reacting to the in-between state would
  // close the window it is opening.
  const prevEnabledRef = useRef(enabled)
  const prevDesktopEnabledRef = useRef(desktopPet.enabled)
  useEffect(() => {
    const wasEnabled = prevEnabledRef.current
    const wasDesktopEnabled = prevDesktopEnabledRef.current
    prevEnabledRef.current = enabled
    prevDesktopEnabledRef.current = desktopPet.enabled
    if (!isMainDesktopWindow) return
    if (wasEnabled && !enabled) {
      void isPetWindowOpen().then((open) => {
        if (open) void destroyPetWindow()
      })
      return
    }
    // Enabling a legacy record can replace the default-on desktop intent
    // with the summon's temporary false. Only an already-enabled pet can
    // turn its window off; enabling must never hide the window being opened.
    if (wasEnabled && enabled && wasDesktopEnabled && !desktopPet.enabled) {
      void isPetWindowOpen().then((open) => {
        if (open) void closePetWindow()
      })
    }
  }, [desktopPet.enabled, enabled, isMainDesktopWindow])

  // Click-through has a dedicated native command that does not reveal or raise
  // the window, so it is reconciled live too.
  useEffect(() => {
    if (!isMainDesktopWindow || !petEnabled || !desktopPet.enabled) return
    let cancelled = false
    void isPetWindowOpen().then((open) => {
      if (cancelled || !open) return
      void setPetClickThrough(desktopPet.clickThrough)
    })
    return () => {
      cancelled = true
    }
  }, [desktopPet.clickThrough, desktopPet.enabled, isMainDesktopWindow, petEnabled])

  // Tear down native pet windows immediately when locking or switching local
  // accounts (F54). AccountGate unmounts PetMount on lock while the native
  // "pet" / "pet-popup" windows sit outside the gate; destroying them here
  // guarantees the prior account's pet never lingers over the lock screen or
  // into the next account's session. Guarded on `state.loaded` so isolated
  // unit tests and React StrictMode remounts do not falsely tear down.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    let active = true
    let offDb: (() => void) | undefined
    let offScope: (() => void) | undefined
    const tearDownForAccountBoundary = () => {
      accountCutoverPending = true
      void destroyPetWindow()
    }
    const checkLockedAndTearDown = () => {
      void import("@/stores/account/account-store")
        .then(({ useAccountStore }) => {
          const state = useAccountStore.getState()
          if (state.loaded && (state.locked || !state.unlockedAccountId)) {
            tearDownForAccountBoundary()
          }
        })
        .catch(() => {})
    }
    // Lazy-import schema/account scope modules so PetMount's static import
    // graph never pulls Tauri transport code ahead of test/runtime setup.
    void Promise.all([
      import("@/lib/db/schema").catch(() => null),
      import("@/lib/accounts/active-account-id").catch(() => null),
    ]).then(([schemaMod, scopeMod]) => {
      if (!active) return
      if (schemaMod) {
        const initialDb = schemaMod.activeDatabaseName()
        offDb = schemaMod.onActiveDatabaseChange(() => {
          if (schemaMod.activeDatabaseName() === initialDb) return
          tearDownForAccountBoundary()
        })
      }
      if (scopeMod) {
        offScope = scopeMod.subscribeAccountScopeChanged(checkLockedAndTearDown)
      }
    })
    return () => {
      active = false
      offDb?.()
      offScope?.()
      checkLockedAndTearDown()
    }
  }, [isMainDesktopWindow])

  // After an account cutover, reconcile the newly mounted account's persisted
  // pet settings against any native overlay window that survived a race (F54).
  useEffect(() => {
    if (!isMainDesktopWindow || !accountCutoverPending || !settings) return
    accountCutoverPending = false
    if (!enabled) {
      void isPetWindowOpen().then((open) => {
        if (open) void destroyPetWindow()
      })
      return
    }
    if (!desktopPet.enabled) {
      void isPetWindowOpen().then((open) => {
        if (open) void closePetWindow()
      })
      return
    }
    void isPetWindowOpen().then((open) => {
      if (!open) return
      const { width, height } = overlayWindowSize(desktopPet.size)
      void setPetWindowSize(width, height)
      void setPetClickThrough(desktopPet.clickThrough)
    })
  }, [
    desktopPet.clickThrough,
    desktopPet.enabled,
    desktopPet.size,
    enabled,
    isMainDesktopWindow,
    settings,
  ])

  // Keep PetSettings in sync with NATIVE window mutations the renderer didn't
  // initiate (a native close, the tray's click-through recovery): the Rust
  // side broadcasts `pet://state-changed` on every open/close/click-through
  // change; patch only on real drift so renderer-initiated changes (which
  // already persisted) don't loop. Independent of `enabled` — a native change
  // must land in settings even while the widget is off.
  //
  // A hidden window always reports `clickThrough: false`, because hiding
  // resets the native flag so a hidden window can never strand the pointer.
  // That is window state, not the user's preference: only an OPEN window's
  // flag is synced, or every hide would erase the preference and the next
  // summon would come back solid.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return onPetNativeStateChanged((native) => {
      // Allow persisting native close/open changes even on fresh profiles whose
      // `petSettings` slice has not been written yet (F52), while still skipping
      // before settings hydrate at all.
      if (!petSettingsView.get()) return
      void updatePetSettings((latest) => {
        const desktop = latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
        const clickThrough = native.open ? native.clickThrough : desktop.clickThrough
        if (desktop.enabled === native.open && desktop.clickThrough === clickThrough) return latest
        return { ...latest, desktopPet: { ...desktop, enabled: native.open, clickThrough } }
      })
    })
  }, [isMainDesktopWindow])

  if (!petEnabled) return null
  return <PetMainRuntime settings={pet} activeCharacterId={activeCharacterId} />
}

export default PetMount
