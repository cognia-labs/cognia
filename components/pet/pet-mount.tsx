// App-wide mount point for the pet (ADR-0273). Reads the pet settings, gates
// the runtime on `enabled`, persists the account seed the figure's bones grow
// from, registers the pet's commands, and owns the lifecycle of the figure
// window and the pet card window.
// The main window hosts the runtime without rendering anything. Mounted once
// per window by the module effects host; it acts only in the main window.

"use client"

import { useEffect, useMemo, useRef } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { petSettingsView, usePetSettingsView } from "@/lib/pet/settings"
import { saveInstallUuid } from "@/stores/settings/view"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
} from "@cognia/plugin-contract/types/pet/index"
import { ensurePetAccountId } from "@/lib/pet/bones/account-id"
import { registerPetCommands } from "@/lib/pet/commands"
import { getWindowRole, isBackgroundSmoke } from "@/lib/platform/window-role"
import { isPetAvailable } from "@/lib/pet/access/availability"
import { overlayWindowOptions, overlayWindowSize } from "@/lib/pet/overlay-geometry"
import {
  closePetWindow,
  destroyPetWindow,
  isPetWindowOpen,
  onPetClickThroughRecovery,
  onPetNativeStateChanged,
  openPetWindow,
  setPetClickThrough,
  setPetShowOverFullscreen,
  setPetWindowSize,
} from "@/lib/tauri/pet-window"
import { destroyPetCard } from "@/lib/tauri/pet-card-window"
import { isTauri } from "@/lib/platform/detect"
import { usePlatform } from "@/hooks/use-platform"
import { onPetConversationRequest, openPetConversation } from "@/lib/pet/open-conversation"
import { onDeliverySourceRequest } from "@/lib/pet/delivery/open-source"
import { onPetSettingsRequest, petSettingsHref } from "@/lib/pet/settings-panes"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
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

  // Resolve the window role once: the shared root layout mounts PetMount in
  // every webview, but the runtime must live only in the main window, the one
  // that holds the account database. The whole decision (window role, host,
  // and the user's setting) belongs to `resolvePetAvailability`, so the
  // command registry, the agent tool and the plugin API answer it exactly the
  // way this mount does.
  const role = useMemo(() => getWindowRole(), [])
  const platform = usePlatform()

  const petEnabled = isPetAvailable({ enabled, role, platform })
  // The main desktop window, where the global-hotkey to command dispatch
  // lives. Structurally allowed here and running under Tauri, but deliberately
  // independent of `enabled`: a chord the user bound to the toggle-window
  // command must still summon the pet when it is currently off, so
  // this asks the predicate with the setting held on.
  const isMainDesktopWindow = isPetAvailable({ enabled: true, role, platform }) && isTauri()
  const desktopPet = { ...DEFAULT_PET_DESKTOP_OVERLAY, ...pet.desktopPet }

  // Only the main window can persist the figure's position and preferences
  // in the active account. Keep the bridge available while the pet is off.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return startPetSettingsFollower()
  }, [isMainDesktopWindow])

  // The figure's bones grow from the account seed; persist one on a fresh
  // install so the figure, the Settings preview and a paired phone agree.
  useEffect(() => {
    if (!petEnabled || !settings) return
    void ensurePetAccountId(settings, saveInstallUuid).catch((error) =>
      console.warn("Pet account seed could not be saved", error)
    )
  }, [petEnabled, settings])

  // Requests to open Settings → Pet from callers that cannot hold the router
  // (the agent's pet_show, a command). Any window with the app router takes
  // them, the pet switched on or not.
  const router = useRouter()
  useEffect(() => {
    if (role !== "main" && role !== "web") return
    const stopSettings = onPetSettingsRequest(({ pane }) => router.push(petSettingsHref(pane)))
    const stopSources = onDeliverySourceRequest((href) => router.push(href))
    return () => {
      stopSettings()
      stopSources()
    }
  }, [role, router])

  // Requests to open the pet conversation: a tap or the menu on the figure,
  // the ⌘K command. The pet conversation is the desktop app's, so only its
  // main window takes them, the pet switched on or not.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return onPetConversationRequest(() => {
      void openPetConversation({ navigate: router.push, showMainWindow }).catch((error) => {
        console.warn("pet conversation could not be opened", error)
        toast.error(t("conversation.openFailed"), {
          description: error instanceof Error ? error.message : String(error),
        })
      })
    })
  }, [isMainDesktopWindow, router, t])

  // Every pet command backs a global hotkey or a tray entry, so all of them
  // are registered on the main desktop window regardless of `enabled`: an
  // unregistered id behind a bound chord is reserved at the OS level yet
  // dispatches to nothing. The toggle summons the pet (switching it on).
  // Titles are localized here (the tray's "All Commands" menu shows them), so
  // a locale switch re-registers with the new strings.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return registerPetCommands({
      windowTitle: t("commands.toggleWindow"),
      cardTitle: t("commands.toggleCard"),
      conversationTitle: t("commands.openConversation"),
      windowActionTitles: {
        "pet.toggle-click-through": t("commands.toggleClickThrough"),
        "pet.toggle-dnd": t("commands.toggleDnd"),
        "pet.reset-position": t("commands.resetPosition"),
        "pet.move-up": t("commands.moveUp"),
        "pet.move-down": t("commands.moveDown"),
        "pet.move-left": t("commands.moveLeft"),
        "pet.move-right": t("commands.moveRight"),
      },
    })
  }, [isMainDesktopWindow, t])

  // Reconcile persisted intent after a cold start. The native window is
  // process-local, so `desktopPet.enabled` can survive a restart while no
  // `pet` webview exists. Probe first and open ONLY when nothing is there:
  // `open_pet_window_claimed`'s existing-window branch reveals the panel and
  // emits `pet://resume`, so calling it unconditionally would re-raise the
  // figure and restart its animation loops on every settings write.
  useEffect(() => {
    if (!isMainDesktopWindow || !petEnabled || !desktopPet.enabled || isBackgroundSmoke()) return
    let cancelled = false
    void isPetWindowOpen().then((open) => {
      if (cancelled || open) return
      void openPetWindow(overlayWindowOptions(desktopPet))
    })
    return () => {
      cancelled = true
    }
    // `desktopPet.position` seeds the first open and must not re-trigger it —
    // see the note above this effect; `showOverFullscreen` reaches an open
    // figure through its own effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    desktopPet.clickThrough,
    desktopPet.enabled,
    desktopPet.size,
    isMainDesktopWindow,
    petEnabled,
  ])

  // Size reaches an open figure live through a native resize that keeps the
  // pet's feet where they stood and never reveals a hidden window. The first
  // hydrated size belongs to the saved frame and is never itself a resize.
  const hydratedSize = settings ? desktopPet.size : null
  const appliedSizeRef = useRef(hydratedSize)
  useEffect(() => {
    if (!isMainDesktopWindow) return
    const oldSize = appliedSizeRef.current
    if (oldSize === hydratedSize) return
    if (hydratedSize === null || oldSize === null || accountCutoverPending) {
      appliedSizeRef.current = hydratedSize
      return
    }
    const previous = petSettingsView.get()?.petSettings?.desktopPet?.position
    if (!previous) appliedSizeRef.current = hydratedSize
    if (!petEnabled && !previous) return
    let cancelled = false
    void isPetWindowOpen()
      .then(async (open) => {
        if (cancelled || (!open && !previous)) return
        const { width, height } = overlayWindowSize(hydratedSize)
        const position =
          previous?.space === "desktop"
            ? await setPetWindowSize(width, height, {
                x: previous.x,
                y: previous.y,
                ...overlayWindowSize(oldSize),
              })
            : await setPetWindowSize(width, height)
        if (cancelled || !position || !previous) return
        await updatePetSettings((latest) => {
          const desktop = latest.desktopPet
          if (
            cancelled ||
            desktop?.size !== hydratedSize ||
            desktop.position?.x !== previous.x ||
            desktop.position.y !== previous.y ||
            desktop.position.space !== previous.space
          )
            return latest
          return {
            ...latest,
            desktopPet: { ...desktop, position: { ...position, space: "desktop" } },
          }
        })
        if (!cancelled) appliedSizeRef.current = hydratedSize
      })
      .catch((error) => console.warn("pet figure resized position could not be saved", error))
    return () => {
      cancelled = true
    }
  }, [hydratedSize, isMainDesktopWindow, petEnabled])

  // Tear the figure and the card down when the pet is switched off by ANY
  // route, not only the switches that call `destroyPetWindow` themselves: a
  // settings import or a sync from another device. Otherwise the always-on-top
  // figure stayed on the desktop, frozen, with no runtime behind it, and the
  // card had nothing left to show. Transitions only (on → off), never a steady "off": a summon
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
      void destroyPetCard()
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

  // Whether the figure stays over full-screen apps reaches an open figure live
  // (a collection-behavior change on macOS, the watcher's rule on Windows);
  // the first render only records what the window was opened with.
  const appliedOverFullscreenRef = useRef(Boolean(desktopPet.showOverFullscreen))
  useEffect(() => {
    const show = Boolean(desktopPet.showOverFullscreen)
    if (!isMainDesktopWindow || !petEnabled || !desktopPet.enabled) return
    if (appliedOverFullscreenRef.current === show) return
    appliedOverFullscreenRef.current = show
    let cancelled = false
    void isPetWindowOpen().then((open) => {
      if (cancelled || !open) return
      void setPetShowOverFullscreen(show)
    })
    return () => {
      cancelled = true
    }
  }, [desktopPet.enabled, desktopPet.showOverFullscreen, isMainDesktopWindow, petEnabled])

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

  // Tear down the native figure and card windows immediately when locking or
  // switching local accounts (F54). AccountGate unmounts PetMount on lock
  // while the native "pet" and "pet-card" windows sit outside the gate;
  // destroying them here guarantees the prior account's pet and its
  // conversation never linger over the lock screen or into the next
  // account's session. Guarded on `state.loaded` so isolated
  // unit tests and React StrictMode remounts do not falsely tear down.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    let active = true
    let offDb: (() => void) | undefined
    let offScope: (() => void) | undefined
    const tearDownForAccountBoundary = () => {
      accountCutoverPending = true
      void destroyPetWindow()
      void destroyPetCard()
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
  // pet settings against any native figure window that survived a race (F54).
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

  useEffect(() => {
    if (!isMainDesktopWindow) return
    return onPetClickThroughRecovery((outcome) => {
      if (outcome === "rejected") toast.error(t("figure.clickThroughFailed"))
      if (outcome === "unconfirmed") toast.error(t("figure.clickThroughUnconfirmed"))
      void updatePetSettings((latest) => {
        const desktop = latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
        if (!desktop.clickThrough) return latest
        return { ...latest, desktopPet: { ...desktop, clickThrough: false } }
      }).catch((error) => {
        console.warn("pet click-through recovery could not be saved", error)
        toast.error(t("figure.clickThroughFailed"))
      })
    })
  }, [isMainDesktopWindow, t])

  // Keep PetSettings in sync with NATIVE window mutations the renderer didn't
  // initiate (such as a native close): the Rust
  // side broadcasts `pet://state-changed` on every open/close/click-through
  // change; patch only on real drift so renderer-initiated changes (which
  // already persisted) don't loop. Independent of `enabled` — a native change
  // must land in settings even while the pet is off.
  //
  // Hiding resets mouse handling. Only a confirmed flag from an open
  // window can replace the preference that the next summon will use.
  useEffect(() => {
    if (!isMainDesktopWindow) return
    return onPetNativeStateChanged((native) => {
      // Allow persisting native close/open changes even on fresh profiles whose
      // `petSettings` slice has not been written yet (F52), while still skipping
      // before settings hydrate at all.
      if (!petSettingsView.get()) return
      void updatePetSettings((latest) => {
        const desktop = latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
        const clickThrough =
          native.open && native.clickThrough !== null ? native.clickThrough : desktop.clickThrough
        if (desktop.enabled === native.open && desktop.clickThrough === clickThrough) return latest
        return { ...latest, desktopPet: { ...desktop, enabled: native.open, clickThrough } }
      })
    })
  }, [isMainDesktopWindow])

  if (!petEnabled || !settings) return null
  return <PetMainRuntime settings={settings} />
}

export default PetMount
