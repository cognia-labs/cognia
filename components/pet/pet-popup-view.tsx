// The desktop-pet click popup window's root view. Rendered by
// `app/(window)/pet-popup/page.tsx` inside the frameless always-on-top "pet-popup" Tauri
// window (window role "popup"), opened when the user right-clicks the sprite.
//
// This is a thin shell over `PetInteractionPanel` (a mini version of the /pet
// console's Home: who the pet is, what it needs most, every care action and a
// quick line to talk), the task list (pet audit F35) and a row of window
// actions. It owns no pet
// controller: usePet reads the main window's profile
// projection over the bridge, and interactions are posted back to the
// main window over the cross-window bridge, which awards XP exactly once.
//
// Why its own window: the sprite window no longer grows/shifts to make room for
// a menu (that resize raced the menu anchor and the wander/throw position
// writes). The popup renders at its natural size in a dedicated OS window —
// never clipped — and dismisses on blur (handled in Rust) or Esc. Rust owns its
// placement: every time the card's size changes this view reports the new
// size and Rust re-places the window against the pet it was opened for.

"use client"

import { useEffect, useRef, useState, type ComponentType } from "react"
import { useFormatter, useTranslations } from "next-intl"
import {
  EyeOffIcon,
  FocusIcon,
  HomeIcon,
  MousePointerClickIcon,
  SlidersHorizontalIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { usePetSettingsView } from "@/lib/pet/settings"
import { usePetStore } from "@/stores/pet/pet-store"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
} from "@cognia/plugin-contract/types/pet/index"
import { startPetSettingsFollower, updateDesktopPetSettings } from "@/lib/pet/settings-sync"
import { usePet } from "@/hooks/pet/use-pet"
import { usePetFocus } from "@/hooks/pet/use-pet-focus"
import { DEFAULT_PET_FOCUS_MS } from "@/lib/pet/focus/focus"
import { useActiveLive2dModel } from "@/hooks/pet/use-active-live2d-model"
import { useActiveSpritePack } from "@/hooks/pet/use-active-sprite-pack"
import { startOverlayPetBridge, type OverlayPetBridge } from "@/lib/pet/events/cross-window-bridge"
import type { PetBridgeInteractionKind } from "@/lib/pet/events/cross-window-protocol"
import type { PetConsoleTab } from "@/lib/pet/console-tabs"
import { scheduleOverlayWindowReveal } from "@/lib/tauri/overlay-reveal"
import { hideDesktopPetWindow } from "@/lib/pet/commands"
import {
  closePetPopup,
  onPetPopupHidden,
  onPetPopupShown,
  resizePetPopup,
  setPetClickThrough,
} from "@/lib/tauri/pet-window"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { resolveEffectiveSkin, selectionFromEffectiveSkin } from "./skins/resolve-effective-skin"
import { resolveCharacterSkinSelection } from "@/lib/pet/binding/resolve-skin"
import { PetInteractionPanel } from "./pet-interaction-panel"
import { PetTaskListView } from "./pet-task-list"
import type { PetTaskTarget } from "@/lib/pet/tasks/task-list"

/** Extra px around the measured card so its drop-shadow isn't clipped by the
 * window edge (the wrapper centers the card with this much breathing room). */
const SHADOW_MARGIN = 16

type PopupWindowActionId = "click-through" | "hide" | "console" | "appearance"

interface PopupWindowAction {
  id: PopupWindowActionId
  label: string
  description?: string
  Icon: ComponentType<{ className?: string }>
}

export function PetPopupView() {
  const t = useTranslations("pet.quickMenu")
  const format = useFormatter()
  const { profile, view } = usePet(undefined)
  const { focusing, focusUntil } = usePetFocus(profile)
  const taskList = usePetStore((s) => s.taskList)
  const pet = usePetSettingsView((s) => s?.petSettings) ?? DEFAULT_PET_SETTINGS
  const cardRef = useRef<HTMLDivElement>(null)

  // Resolve the effective skin so the popup's stat-card avatar matches the
  // floating sprite (Live2D when picked + ready, otherwise SVG) instead of
  // always drawing the SVG mascot.
  const bridgedSelection = usePetStore((s) => s.appearanceSelection)
  const preferredSelection = bridgedSelection ?? resolveCharacterSkinSelection(pet, undefined)
  const { modelId, row: activeModel, coreReady } = useActiveLive2dModel(pet, preferredSelection)
  const { row: activeSpritePack } = useActiveSpritePack(pet, preferredSelection)
  const mediaPackId = preferredSelection.skinId === "media" ? preferredSelection.packId : undefined
  const effectiveSkin = resolveEffectiveSkin(preferredSelection.skinId, {
    coreReady,
    hasActiveModel: Boolean(modelId),
    modelReady: activeModel?.compatibility?.status !== "invalid",
    hasActiveSpritePack: Boolean(activeSpritePack),
    mediaPackId,
  })
  const selection = selectionFromEffectiveSkin(effectiveSkin, {
    modelId,
    packId: activeSpritePack?.id,
    mediaPackId,
  })

  // Paint through to the desktop while mounted (transparent page background).
  useEffect(() => {
    const root = document.documentElement
    root.dataset.petOverlay = "1"
    return () => {
      delete root.dataset.petOverlay
    }
  }, [])

  // The popup webview survives blur-hides for cheap re-show, so it follows the
  // other windows' pet-settings writes rather than rendering its boot copy.
  useEffect(() => startPetSettingsFollower(), [])

  // Reveal the popup only AFTER the first painted frame. Rust creates it
  // `visible(false)` and no longer shows it on the create path, so the user
  // never sees the pre-hydration opaque page background flash inside what must
  // be a transparent window (see `lib/tauri/overlay-reveal.ts`). Focus after showing so
  // the native blur-to-close behaves exactly like a system context menu.
  useEffect(() => scheduleOverlayWindowReveal({ focus: true }), [])

  // Cross-window bridge: post interactions back to the main window. Held in a
  // ref so the panel callbacks don't re-bind every render.
  const bridgeRef = useRef<OverlayPetBridge | null>(null)
  useEffect(() => {
    const bridge = startOverlayPetBridge()
    bridgeRef.current = bridge
    return () => {
      bridge.dispose()
      bridgeRef.current = null
    }
  }, [])
  const send = (kind: PetBridgeInteractionKind, text?: string) =>
    bridgeRef.current?.sendInteraction(kind, text)

  // Esc dismisses the popup (blur dismissal is handled natively in Rust).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void closePetPopup()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  // Native blur-hide (`pet-popup://hidden`): the window survives for cheap
  // re-show, but the panel's transient UI (expanded talk composer) must not —
  // remount it so the next open starts from the collapsed baseline instead of
  // whatever mid-interaction state the blur froze.
  const [panelSession, setPanelSession] = useState(0)
  useEffect(() => onPetPopupHidden(() => setPanelSession((k) => k + 1)), [])

  // Fit the window to the card's natural size. Rust re-places the window
  // against the pet on every size write (above it, flipped below when there is
  // no room, always on-screen), so the composer opening or closing never runs
  // the popup off the screen or leaves a gap between it and the pet.
  const lastSize = useRef<{ w: number; h: number } | null>(null)
  const fitRef = useRef<() => void>(() => {})
  useEffect(() => {
    const el = cardRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const fit = () => {
      const w = Math.ceil(el.offsetWidth) + SHADOW_MARGIN
      const h = Math.ceil(el.offsetHeight) + SHADOW_MARGIN
      if (w <= SHADOW_MARGIN || h <= SHADOW_MARGIN) return
      const prev = lastSize.current
      if (prev && prev.w === w && prev.h === h) return
      lastSize.current = { w, h }
      void resizePetPopup(w, h)
    }
    fitRef.current = fit
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    fit()
    return () => {
      ro.disconnect()
      fitRef.current = () => {}
    }
  }, [])

  // A re-show resets the native window to the size estimate (and re-anchors
  // it to wherever the pet is now), while this webview still remembers the
  // card size it last reported, so an unchanged card would never fit again.
  // Forget it and fit now.
  useEffect(
    () =>
      onPetPopupShown(() => {
        lastSize.current = null
        fitRef.current()
      }),
    []
  )

  // Overlay-only window actions. Each closes the popup afterwards so the
  // action feels like selecting a menu item.
  const onClickThrough = () => {
    // Wait for the main account to save before disabling native mouse input.
    void updateDesktopPetSettings(() => ({ clickThrough: true }), DEFAULT_PET_DESKTOP_OVERLAY)
      .then(() => setPetClickThrough(true))
      .finally(() => closePetPopup())
      .catch(() => {})
  }
  // The same "put away" as the console header and the title bar: close the
  // sprite window AND persist it, so the pet stays away after a restart.
  // Hiding the sprite window also hides this popup (handled in Rust), so no
  // explicit close call is needed here.
  const onHideDesktopPet = () => void hideDesktopPetWindow()
  const openConsoleTab = (tab: PetConsoleTab) => {
    // Console navigation happens in the main window (it owns the router);
    // raise it first, then dismiss like a menu selection.
    void showMainWindow()
    bridgeRef.current?.sendOpenConsole(tab)
    void closePetPopup()
  }

  // A task row opens its own place in the main window (it owns the router).
  const openTask = (target: PetTaskTarget) => {
    void showMainWindow()
    bridgeRef.current?.sendOpenTask(target)
    void closePetPopup()
  }

  // Focus (ADR-0058 D18) is written by the main window, which owns the
  // profile; this asks for exactly what the button showed, so a stale card
  // can never flip a session the other way.
  const onFocus = () => {
    bridgeRef.current?.sendFocus(
      focusing ? { action: "end" } : { action: "start", durationMs: DEFAULT_PET_FOCUS_MS }
    )
    void closePetPopup()
  }

  // Dispatched by id from the click handler, so the list below stays plain
  // render data and no handler that reads a ref travels through it.
  const runWindowAction = (id: PopupWindowActionId) => {
    switch (id) {
      case "click-through":
        return onClickThrough()
      case "hide":
        return onHideDesktopPet()
      case "console":
        return openConsoleTab("home")
      case "appearance":
        return openConsoleTab("appearance")
    }
  }
  const windowActions: PopupWindowAction[] = [
    {
      id: "click-through",
      label: t("clickThrough"),
      description: t("clickThroughDescription"),
      Icon: MousePointerClickIcon,
    },
    { id: "hide", label: t("hideDesktopPet"), Icon: EyeOffIcon },
    { id: "console", label: t("openConsole"), Icon: HomeIcon },
    { id: "appearance", label: t("openAppearance"), Icon: SlidersHorizontalIcon },
  ]

  return (
    <div className="flex min-h-screen w-screen items-center justify-center bg-transparent p-2">
      <div
        ref={cardRef}
        data-testid="pet-popup-card"
        className="w-max rounded-xl border bg-popover p-3 shadow-lg"
      >
        {profile && view ? (
          <PetInteractionPanel
            key={panelSession}
            profile={profile}
            view={view}
            onCare={(kind) => send(kind)}
            onTalk={(text) => send("talked", text)}
            onOpenHatch={() => openConsoleTab("home")}
            skinId={effectiveSkin}
            selection={selection}
          />
        ) : null}
        <PetTaskListView list={taskList} onOpen={openTask} className="mt-3 border-t pt-3" />
        {/* Window actions: a compact 2×2 grid instead of a stacked list, so
            the card stays short enough to sit above the pet on a small
            screen without flipping below it. */}
        <div
          role="group"
          aria-label={t("windowActions")}
          data-testid="pet-popup-window-actions"
          className="mt-3 grid grid-cols-2 gap-1 border-t pt-3"
        >
          {profile ? (
            <Button
              size="sm"
              variant={focusing ? "secondary" : "ghost"}
              data-testid="pet-popup-focus"
              data-focusing={focusing || undefined}
              title={t("focus.description")}
              aria-description={t("focus.description")}
              aria-pressed={focusing}
              className="col-span-2 h-8 min-w-0 justify-start gap-2 px-2 text-xs"
              onClick={onFocus}
            >
              <FocusIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">
                {focusing && focusUntil !== null
                  ? t("focus.end", {
                      until: format.dateTime(new Date(focusUntil), { timeStyle: "short" }),
                    })
                  : t("focus.start")}
              </span>
            </Button>
          ) : null}
          {windowActions.map(({ id, label, description, Icon }) => (
            <Button
              key={id}
              size="sm"
              variant="ghost"
              data-window-action={id}
              title={description}
              aria-description={description}
              className="h-8 min-w-0 justify-start gap-2 px-2 text-xs"
              onClick={() => runWindowAction(id)}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{label}</span>
            </Button>
          ))}
        </div>
      </div>
    </div>
  )
}
