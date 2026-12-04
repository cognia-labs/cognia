// The transparent desktop-pet overlay window's root view. Rendered by
// `app/(app)/pet-overlay/page.tsx` inside the frameless always-on-top "pet" Tauri
// window (window role "overlay"). It owns NO controller: a read-only pet
// profile projection and the ephemeral visual state / one-shots / bubble
// arrive over the cross-window bridge. User
// interactions are posted back to the main window, which awards XP exactly once.
//
// Responsibilities:
//  - Make the window paint through to the desktop (`data-pet-overlay` on <html>).
//  - Render the pet (effective skin) + its speech bubble, centered.
//  - Drag the OS window with a small movement threshold (rAF-throttled),
//    converting the pointer's CSS-pixel deltas to the desktop units every
//    window coordinate uses (points on macOS, physical pixels elsewhere), and
//    persist the resting position into PetSettings on pointer-up.
//  - Follow pet-settings writes made in the other windows (size, wander,
//    gaze, click-through), so this long-lived webview never runs on the copy
//    it booted with.
//  - Treat a non-drag click as a "pet" interaction (mirrors the widget delight).
//
// The right-click quick menu wraps the stable `data-testid="pet-overlay-root"`
// container; opening it grows the window for menu space and restores it on close.

"use client"

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useReducedMotion } from "motion/react"
import { useTranslations } from "next-intl"
import { usePetSettingsView } from "@/lib/pet/settings"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  DEFAULT_PET_WANDER,
  type PetSettings,
} from "@/types/pet"
import { usePet } from "@/hooks/pet/use-pet"
import { usePetAnimationState } from "@/hooks/pet/use-pet-animation-state"
import { useActiveLive2dModel } from "@/hooks/pet/use-active-live2d-model"
import { useActiveSpritePack } from "@/hooks/pet/use-active-sprite-pack"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { usePetLookTarget } from "@/hooks/pet/use-pet-look-target"
import { usePetLocomotion } from "@/hooks/pet/use-pet-locomotion"
import { usePetDragGesture } from "@/hooks/pet/use-pet-drag-gesture"
import { usePetFocus } from "@/hooks/pet/use-pet-focus"
import { usePetStore } from "@/stores/pet/pet-store"
import {
  startOverlayPetBridge,
  type PetOpenAttentionTarget,
} from "@/lib/pet/events/cross-window-bridge"
import { startPetSettingsFollower, updateDesktopPetSettings } from "@/lib/pet/settings-sync"
import { scheduleOverlayWindowReveal } from "@/lib/tauri/overlay-reveal"
import {
  getPetWindowPosition,
  getPetWorkArea,
  onPetResume,
  onPetSuspend,
  openPetPopup,
  setPetWindowPosition,
} from "@/lib/tauri/pet-window"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import type { PetConsoleTab } from "@/lib/pet/console-tabs"
import {
  MIN_THROW_SPEED,
  overlayWindowSize,
  petBoxScreenRect,
  resolveCssToDesktopScale,
  resolveGroundTop,
  walkBoundsX,
} from "@/lib/pet/overlay-geometry"
import { isMacOs } from "@/lib/platform/os"
import { LIVE2D_ONE_SHOT_HOLD_MS } from "@/lib/pet/live2d/constants"
import { POPUP_INITIAL_HEIGHT, POPUP_INITIAL_WIDTH } from "@/lib/pet/popup-geometry"
import { reactionForZone, resolveHitZone } from "@/lib/pet/interaction/hit-zones"
import { withCareCondition } from "@/lib/pet/state/reducer"
import { resolveCharacterSkinSelection } from "@/lib/pet/binding/resolve-skin"
import { resolveEffectiveSkin, selectionFromEffectiveSkin } from "./skins/resolve-effective-skin"
import { PetRenderer } from "./pet-renderer"
import { PetBubbleView } from "./pet-bubble"

export function PetOverlayView() {
  const t = useTranslations("pet.overlay")
  const settings = usePetSettingsView((s) => s)
  const pet: PetSettings = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const desktopPet = pet.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  const size = desktopPet.size ?? DEFAULT_PET_DESKTOP_OVERLAY.size

  // Unified skin resolution — identical to the in-app widget: live2d renders
  // only when picked, the Cubism runtime is ready, and an active model exists;
  // otherwise the SVG mascot.
  const bridgedSelection = usePetStore((s) => s.appearanceSelection)
  const bridgedLookTarget = usePetStore((s) => s.lookTarget)
  const preferredSelection = bridgedSelection ?? resolveCharacterSkinSelection(pet, undefined)
  const { modelId, row: activeModel, coreReady } = useActiveLive2dModel(pet, preferredSelection)
  const { row: activeSpritePack } = useActiveSpritePack(pet, preferredSelection)
  const skinId = resolveEffectiveSkin(preferredSelection.skinId, {
    coreReady,
    hasActiveModel: Boolean(modelId),
    modelReady: activeModel?.compatibility?.status !== "invalid",
    hasActiveSpritePack: Boolean(activeSpritePack),
    mediaPackId: preferredSelection.skinId === "media" ? preferredSelection.packId : undefined,
  })
  const selection = selectionFromEffectiveSkin(skinId, {
    modelId,
    packId: activeSpritePack?.id,
    mediaPackId: preferredSelection.skinId === "media" ? preferredSelection.packId : undefined,
  })

  const osReduced = useReducedMotion()
  const reduced = pet.motion === "reduced" || (pet.motion === "auto" && Boolean(osReduced))

  const { profile, view } = usePet(undefined)
  // Focus (ADR-0058 D18): no wandering, gaze, idle motion or sound. What the
  // person does to the pet (a drag, a tap's flourish) still shows.
  const { focusing } = usePetFocus(profile)
  const { state, oneShot } = usePetAnimationState(
    reduced,
    // Cubism motions run longer than the SVG specs — hold shots so they finish.
    skinId === "live2d" ? { holdFloorMs: LIVE2D_ONE_SHOT_HOLD_MS } : {}
  )
  const bubble = usePetStore((s) => s.bubble)
  const petBoxRef = useRef<HTMLDivElement>(null)
  const bubbleAnchorRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = petBoxRef.current
    const anchor = bubbleAnchorRef.current
    const root = box?.parentElement
    if (!bubble || !box || !anchor || !root) return

    // The SVG's stage scaling leaves transparent space above the egg/body.
    // Anchor to its visible silhouette, keeping the render/drag box in place.
    const positionBubble = () => {
      const art = box.querySelector('[data-pet-part="egg"], [data-pet-part="body"]') ?? box
      const top = art.getBoundingClientRect().top
      anchor.style.bottom = `${Math.round(root.getBoundingClientRect().bottom - top + 8)}px`
    }
    positionBubble()
    // Motion applies its initial transforms on the next frame. Async skin
    // loads can replace the fallback SVG later; neither needs a polling loop.
    let frame = requestAnimationFrame(positionBubble)
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(positionBubble)
    })
    observer.observe(box, { childList: true, subtree: true })
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [bubble, size, skinId, profile?.stage, view?.effectiveBones])
  const hidden = useDocumentHidden()
  const [pointerDown, setPointerDown] = useState(false)
  const [dragging, setDragging] = useState(false)
  // Native hide/show signal from Rust (`pet://suspend` / `pet://resume`): a
  // hidden Tauri window does NOT reliably flip `document.hidden`, so without
  // this the ticker/rAF loops kept burning CPU behind a hidden overlay.
  const [nativeSuspended, setNativeSuspended] = useState(false)
  const mountedRef = useRef(true)
  const nativeSuspendedRef = useRef(false)
  const suspendEpochRef = useRef(0)
  // Track whether `pet://suspend` arrived before a resumed reveal finished so
  // re-opening a hide-before-first-paint window can still finish reveal/resize (F53).
  const needsRevealOnResumeRef = useRef(false)
  const resumeRevealCancelRef = useRef<(() => void) | null>(null)
  const dragSeqRef = useRef(0)
  const originRef = useRef<{
    seq: number
    pointerId: number
    winX: number | null
    winY: number | null
    scale: number
    pendingMove: { dx: number; dy: number } | null
    pendingRelease: { dx: number; dy: number; vx: number; vy: number } | null
    cancelled: boolean
  } | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      resumeRevealCancelRef.current?.()
      resumeRevealCancelRef.current = null
    }
  }, [])
  useEffect(() => {
    const offSuspend = onPetSuspend(() => {
      nativeSuspendedRef.current = true
      suspendEpochRef.current += 1
      needsRevealOnResumeRef.current = true
      if (originRef.current) {
        originRef.current.cancelled = true
        originRef.current = null
      }
      setPointerDown(false)
      setDragging(false)
      setNativeSuspended(true)
    })
    const offResume = onPetResume(() => {
      nativeSuspendedRef.current = false
      setNativeSuspended(false)
      if (needsRevealOnResumeRef.current) {
        needsRevealOnResumeRef.current = false
        resumeRevealCancelRef.current?.()
        resumeRevealCancelRef.current = scheduleOverlayWindowReveal()
      }
    })
    return () => {
      offSuspend()
      offResume()
    }
  }, [])
  // The native cursor is in desktop units, so the pet's box must be too: the
  // window's CSS-pixel screen origin converted to desktop units (unchanged on
  // macOS, where both are points; times this webview's pixel ratio
  // elsewhere), plus the box's inset (it is centered horizontally and
  // bottom-anchored inside the window's bubble headroom).
  const nativeLookTarget = usePetLookTarget({
    enabled: pet.gazeFollowing !== false && !reduced && !focusing,
    native: true,
    suspended: hidden || nativeSuspended || desktopPet.clickThrough,
    getBounds: () => {
      const scale = resolveCssToDesktopScale(null, window.devicePixelRatio, isMacOs())
      return {
        left: (window.screenX + Math.max(0, window.innerWidth - size) / 2) * scale,
        top: (window.screenY + Math.max(0, window.innerHeight - size)) * scale,
        width: size * scale,
        height: size * scale,
      }
    },
  })
  const lookTarget = nativeLookTarget ?? bridgedLookTarget

  // Last user-interaction timestamp (perf clock — same one the locomotion io
  // uses) feeding the "only move after interaction" wander gate. Stamped by
  // the bridge `sendInteraction` wrapper below.
  const lastInteractionRef = useRef<number | null>(null)

  // Paint through to the desktop while this window is mounted.
  useEffect(() => {
    const root = document.documentElement
    root.dataset.petOverlay = "1"
    return () => {
      delete root.dataset.petOverlay
    }
  }, [])

  // This webview lives as long as the overlay does (hide/show reuses it), so
  // it follows the other windows' pet-settings writes instead of rendering
  // the size / wander / gaze it booted with.
  useEffect(() => startPetSettingsFollower(), [])

  // Reveal the sprite window only AFTER the first painted frame. Rust creates
  // it `visible(false)` and no longer shows it on open — see
  // `lib/tauri/overlay-reveal.ts` for the full Windows transparency rationale (shared
  // with the click popup). No focus: the sprite must never steal it.
  useEffect(() => scheduleOverlayWindowReveal(), [])

  // Single cross-window bridge: subscribes the per-window store to inbound
  // messages (requesting the current snapshot on connect) and exposes
  // `sendInteraction` to the click handler + quick menu via a stable ref so the
  // pointer callbacks don't re-bind every render.
  const sendInteractionRef = useRef<
    (kind: "fed" | "played" | "petted" | "talked", text?: string) => void
  >(() => {})
  // A bubble action (e.g. "Open Insights" or "Review now") routes to the main
  // window, which owns the router, exactly the way the popup's "open console" does.
  const sendOpenConsoleRef = useRef<(tab: PetConsoleTab) => void>(() => {})
  const sendOpenAttentionRef = useRef<(target: PetOpenAttentionTarget) => void>(() => {})
  const settleAtRef = useRef<(x: number, y: number) => void>(() => {})
  useEffect(() => {
    const bridge = startOverlayPetBridge({
      // Smart-Moving: main-window activity counts as "interaction" for the
      // wander gate. Stamp OUR clock — the gate runs on performance.now(),
      // not the epoch ms carried on the wire.
      onActivity: () => {
        lastInteractionRef.current = performance.now()
      },
      // Main-window keyboard move / reset updates the locomotion anchor so
      // autonomous wandering continues from the new resting position (F56).
      onReposition: (x, y) => {
        settleAtRef.current(x, y)
      },
    })
    sendInteractionRef.current = (kind, text) => {
      lastInteractionRef.current = performance.now()
      if (text === undefined) bridge.sendInteraction(kind)
      else bridge.sendInteraction(kind, text)
    }
    sendOpenConsoleRef.current = (tab) => bridge.sendOpenConsole(tab)
    sendOpenAttentionRef.current = (target) => bridge.sendOpenAttention?.(target)
    return () => {
      sendInteractionRef.current = () => {}
      sendOpenConsoleRef.current = () => {}
      sendOpenAttentionRef.current = () => {}
      bridge.dispose()
    }
  }, [])

  const openAnchoredPopup = () => {
    if (!mountedRef.current || nativeSuspendedRef.current) return
    const epoch = suspendEpochRef.current
    void (async () => {
      const [pos, workArea] = await Promise.all([getPetWindowPosition(), getPetWorkArea()])
      // Guard against hiding, suspending, or unmounting the overlay while the
      // async geometry IPC was in flight so a stale right-click cannot pop an
      // orphaned menu after the pet was put away (F51).
      if (
        !pos ||
        !mountedRef.current ||
        nativeSuspendedRef.current ||
        suspendEpochRef.current !== epoch
      ) {
        return
      }
      const scale = resolveCssToDesktopScale(
        workArea?.scaleFactor,
        window.devicePixelRatio,
        isMacOs()
      )
      await openPetPopup({
        width: POPUP_INITIAL_WIDTH,
        height: POPUP_INITIAL_HEIGHT,
        anchor: petBoxScreenRect(pos, size, scale),
      })
    })()
  }

  // Right-click opens the click popup in its own "pet-popup" window (the menu +
  // interaction panel + talk composer live there). The sprite window never
  // resizes or shifts for a menu. The popup is anchored to the pet's own box
  // (desktop units, its insets scaled by the monitor this window is on); the native
  // side places it above the pet (below when there is no room), clamps it to
  // that monitor's work area, and re-places it whenever it fits itself to its
  // card. Left-click (pet/drag) and the bubble are untouched.
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    openAnchoredPopup()
  }

  // Keyboard fallback when focus reaches the overlay (F11, F56): Enter/Space
  // opens the quick menu; Arrow keys nudge the pet position, clamp to the work
  // area, settle locomotion, and persist the new spot.
  const handlePetKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault()
      openAnchoredPopup()
      return
    }
    const step = e.shiftKey ? 48 : 16
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0
    if (dx === 0 && dy === 0) return
    e.preventDefault()
    if (!mountedRef.current || nativeSuspendedRef.current) return
    const epoch = suspendEpochRef.current
    void (async () => {
      const [pos, workArea] = await Promise.all([getPetWindowPosition(), getPetWorkArea()])
      if (
        !pos ||
        !mountedRef.current ||
        nativeSuspendedRef.current ||
        suspendEpochRef.current !== epoch
      ) {
        return
      }
      const scale = resolveCssToDesktopScale(
        workArea?.scaleFactor,
        window.devicePixelRatio,
        isMacOs()
      )
      let nextX = Math.round(pos.x + dx * scale)
      let nextY = Math.round(pos.y + dy * scale)
      if (workArea) {
        const winSize = overlayWindowSize(size)
        const { minX, maxX } = walkBoundsX(workArea, winSize.width * scale)
        const minY = workArea.y
        const maxY = Math.max(minY, resolveGroundTop(workArea, winSize.height * scale))
        nextX = Math.min(maxX, Math.max(minX, nextX))
        nextY = Math.min(maxY, Math.max(minY, nextY))
      }
      await setPetWindowPosition(nextX, nextY)
      settleAtRef.current(nextX, nextY)
      await persistRef.current(nextX, nextY)
    })()
  }

  // Persist the resting position back into PetSettings, merged into the
  // freshly persisted record under the cross-window lock. A component
  // snapshot here reverted every pet setting the main window had changed
  // since this overlay opened (wander settles long after the closure that
  // scheduled them was rendered, and `save` replaces `petSettings` whole).
  const persistOverlayPosition = async (x: number, y: number) => {
    await updateDesktopPetSettings(
      () => ({ position: { x, y, space: "desktop" } }),
      DEFAULT_PET_DESKTOP_OVERLAY
    )
  }
  const persistRef = useRef(persistOverlayPosition)
  useEffect(() => {
    persistRef.current = persistOverlayPosition
  })

  // Autonomous wandering + drag-throw physics. Pauses while the user drags,
  // the quick menu is open, a bubble is showing, the window is hidden,
  // click-through is on (a wandering pet you cannot grab is disorienting), or
  // the pet is focusing.
  const wander = desktopPet.wander ?? DEFAULT_PET_WANDER
  const locomotionPaused =
    pointerDown ||
    dragging ||
    Boolean(bubble) ||
    hidden ||
    nativeSuspended ||
    desktopPet.clickThrough ||
    focusing
  const { locomotion, beginThrow, settleAt } = usePetLocomotion({
    enabled: !reduced,
    paused: locomotionPaused,
    wander,
    lowPower: pet.lowPower ?? false,
    statsChaos: view?.effectiveStats.chaos ?? 0,
    petSize: size,
    lastInteractionAtMs: () => lastInteractionRef.current,
    onSettle: (x, y) => void persistRef.current(x, y),
    // A fall/throw settling plays the impact squash + dust locally.
    onLand: () => usePetStore.getState().enqueueOneShot("land"),
  })
  useEffect(() => {
    settleAtRef.current = settleAt
  }, [settleAt])

  const finishDragRef = useRef<
    (x: number, y: number, vx: number, vy: number, scale: number) => void
  >(() => {})
  useEffect(() => {
    finishDragRef.current = (x, y, vx, vy, scale) => {
      // The throw threshold is a feel, measured in CSS px/s so it does not
      // change with the display; the physics runs in physical px.
      if (!reduced && Math.hypot(vx, vy) >= MIN_THROW_SPEED) {
        // A flick → ballistic fall; the landing persists the position.
        beginThrow(x, y, vx * scale, vy * scale)
      } else {
        // A placement: apply the final drop coordinates to the OS window too
        // (pointer-up cancels any un-flushed rAF move), then adopt and persist
        // the resting spot (F50).
        void setPetWindowPosition(x, y)
        settleAt(x, y)
        void persistRef.current(x, y)
      }
    }
  }, [beginThrow, reduced, settleAt])

  // Drag the OS window: the click-vs-drag threshold and release-velocity
  // sampling live in the shared gesture hook (also used by the in-app
  // widget); this view only owns what "moving" means here — the window's own
  // screen origin, fetched async on pointerdown since drag deltas must apply
  // relative to it once it lands.
  //
  // Units: the gesture reports CSS-pixel deltas (pointer `screenX`/`screenY`)
  // while the window origin and every position command are desktop units
  // (points on macOS, physical pixels elsewhere). The scale is captured with
  // the origin (the work area's factor, else 1 on macOS / this webview's pixel
  // ratio elsewhere); without it the pet slid out from under the cursor at
  // half speed on a 2x Windows display. On macOS it stays 1 on every display,
  // so a drag across a Retina and a 1x screen tracks the cursor throughout.
  const dragGesture = usePetDragGesture({
    onDragStart: () => setDragging(true), // pause wandering while the user holds the pet
    onDragMove: (dx, dy) => {
      const o = originRef.current
      if (!o || o.cancelled) return
      if (o.winX == null || o.winY == null) {
        // Origin IPC is still in flight: remember the latest delta so it
        // replays as soon as the starting window position resolves (F50).
        o.pendingMove = { dx, dy }
        return
      }
      void setPetWindowPosition(o.winX + dx * o.scale, o.winY + dy * o.scale)
    },
    onRelease: ({ wasDrag, dx, dy, vx, vy, event }) => {
      setPointerDown(false)
      const o = originRef.current
      originRef.current = null
      if (wasDrag) {
        setDragging(false)
        if (o && !o.cancelled) {
          if (o.winX != null && o.winY != null) {
            finishDragRef.current(o.winX + dx * o.scale, o.winY + dy * o.scale, vx, vy, o.scale)
          } else {
            // Fast drag finished before the initial geometry promise resolved:
            // stash the release so the async continuation replays it once the
            // starting window origin arrives (F50).
            o.pendingRelease = { dx, dy, vx, vy }
          }
        }
        return
      }
      if (o) o.cancelled = true
      // A non-drag tap resolves the touched body zone → a zone-specific local
      // flourish (head=love, belly=happy, tail=surprised, body=petted) while
      // still sending the existing "petted" interaction over the bridge (XP
      // unchanged). The touch SFX rides this genuine user gesture (autoplay-safe).
      const rect = (event.currentTarget as Element).getBoundingClientRect()
      const localX = event.clientX - rect.left
      const localY = event.clientY - rect.top
      const zone = resolveHitZone(localX, localY, rect.width || size, locomotion.facing)
      usePetStore.getState().enqueueOneShot(reactionForZone(zone))
      sendInteractionRef.current("petted")
      void import("@/lib/pet/audio/sfx").then((m) =>
        m.playPetSfx("touch", pet.sound, {
          reducedMotion: reduced,
          nowHour: new Date().getHours(),
          isUserGesture: true,
          focusing,
        })
      )
    },
    onCancel: ({ wasDrag }) => {
      setPointerDown(false)
      if (wasDrag) setDragging(false)
      if (originRef.current) originRef.current.cancelled = true
      originRef.current = null
    },
  })

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return // left button only; right-click stays free for the menu
    // Capture the screen origin synchronously (inside the gesture hook) so
    // click-vs-drag disambiguation never races this async window-position
    // fetch; fill the window origin when it lands.
    setPointerDown(true)
    const seq = ++dragSeqRef.current
    const epoch = suspendEpochRef.current
    const origin = {
      seq,
      pointerId: e.pointerId,
      winX: null as number | null,
      winY: null as number | null,
      scale: resolveCssToDesktopScale(null, window.devicePixelRatio, isMacOs()),
      pendingMove: null as { dx: number; dy: number } | null,
      pendingRelease: null as { dx: number; dy: number; vx: number; vy: number } | null,
      cancelled: false,
    }
    originRef.current = origin
    void (async () => {
      const [winPos, workArea] = await Promise.all([getPetWindowPosition(), getPetWorkArea()])
      if (
        origin.cancelled ||
        !mountedRef.current ||
        nativeSuspendedRef.current ||
        suspendEpochRef.current !== epoch ||
        dragSeqRef.current !== seq
      ) {
        return
      }
      const base = winPos ?? { x: 0, y: 0 }
      origin.winX = base.x
      origin.winY = base.y
      origin.scale = resolveCssToDesktopScale(
        workArea?.scaleFactor,
        window.devicePixelRatio,
        isMacOs()
      )
      if (origin.pendingRelease) {
        const r = origin.pendingRelease
        origin.pendingRelease = null
        finishDragRef.current(
          origin.winX + r.dx * origin.scale,
          origin.winY + r.dy * origin.scale,
          r.vx,
          r.vy,
          origin.scale
        )
        return
      }
      if (origin.pendingMove && originRef.current === origin) {
        const m = origin.pendingMove
        origin.pendingMove = null
        void setPetWindowPosition(
          origin.winX + m.dx * origin.scale,
          origin.winY + m.dy * origin.scale
        )
      }
    })()
    dragGesture.onPointerDown(e)
  }

  const handleLostPointerCapture = (e: React.PointerEvent) => {
    if (originRef.current?.pointerId === e.pointerId) {
      dragGesture.onPointerCancel(e)
    }
  }

  const containerStyle = useMemo(() => ({ width: size, height: size }), [size])

  // Celebratory SFX on level-up / evolve. Post-interaction (no user gesture):
  // plays only if the AudioContext was already unlocked by an earlier tap,
  // otherwise a silent no-op.
  const lastCelebrateRef = useRef<string | null>(null)
  useEffect(() => {
    if ((oneShot === "levelUp" || oneShot === "evolving") && oneShot !== lastCelebrateRef.current) {
      void import("@/lib/pet/audio/sfx").then((m) =>
        m.playPetSfx("levelUp", pet.sound, {
          reducedMotion: reduced,
          nowHour: new Date().getHours(),
          isUserGesture: false,
          focusing,
        })
      )
    }
    lastCelebrateRef.current = oneShot
  }, [oneShot, pet.sound, reduced, focusing])

  return (
    <div
      data-testid="pet-overlay-root"
      data-pet-overlay-root
      onContextMenu={handleContextMenu}
      // Bottom-anchored so the pet's feet sit on the window bottom — the
      // wander ground math rests the window bottom on the work-area bottom.
      className="relative flex h-screen w-screen select-none flex-col items-center justify-end overflow-hidden bg-transparent"
    >
      {bubble && (
        <div
          ref={bubbleAnchorRef}
          className="pointer-events-none absolute inset-x-2 z-10 flex justify-center"
          style={{ bottom: size + 8 }}
        >
          <PetBubbleView
            bubble={bubble}
            className="after:left-1/2 after:-translate-x-1/2"
            // Clickable only while the overlay takes the pointer: with
            // click-through on, the whole window ignores the cursor, and the
            // widget or the pet console remain the way in.
            onAction={(action) => {
              void showMainWindow()
              if (action.kind === "open-attention") {
                sendOpenAttentionRef.current(action)
              } else {
                sendOpenConsoleRef.current(action.tab)
              }
              usePetStore.getState().setBubble(null)
            }}
          />
        </div>
      )}
      {profile && view ? (
        <div
          ref={petBoxRef}
          data-testid="pet-overlay-pet"
          role="img"
          tabIndex={0}
          aria-label={t("petLabel")}
          className="shrink-0 cursor-grab touch-none rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          style={containerStyle}
          onKeyDown={handlePetKeyDown}
          onPointerDown={handlePointerDown}
          onPointerMove={dragGesture.onPointerMove}
          onPointerUp={dragGesture.onPointerUp}
          onPointerCancel={dragGesture.onPointerCancel}
          onLostPointerCapture={handleLostPointerCapture}
        >
          <PetRenderer
            bones={view.effectiveBones}
            stage={profile.stage}
            state={withCareCondition(state, view.condition)}
            oneShot={oneShot}
            flavor={profile.evolutionFlavor}
            reducedMotion={reduced}
            size={size}
            skinId={skinId}
            selection={selection}
            renderPriority="interactive"
            lookTarget={lookTarget}
            lowPower={pet.lowPower}
            locomotion={locomotion}
            mood={view.mood}
            speaking={Boolean(bubble)}
            held={dragging}
            // Pause idle micro-motion while hidden (document OR native window),
            // or click-through (a pet the user can't interact with doesn't
            // need to keep breathing). Focus holds it still too, except while
            // the person holds it or a flourish they caused is playing.
            paused={
              hidden ||
              nativeSuspended ||
              desktopPet.clickThrough ||
              (focusing && !dragging && oneShot === null)
            }
          />
        </div>
      ) : null}
    </div>
  )
}
