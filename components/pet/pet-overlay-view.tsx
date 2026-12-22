// The pet figure window's root view (ADR-0273). Rendered by
// `app/(window)/pet-overlay/page.tsx` inside the frameless always-on-top "pet"
// Tauri window (window role "overlay"). It holds no data of its own: what to
// draw (the look and do not disturb) arrives from the main window over the
// figure bridge, and what the figure's menu asks for goes back the same way.
//
// Responsibilities:
//  - Make the window paint through to the desktop (`data-pet-overlay` on <html>).
//  - Render the figure, bottom-anchored, with the expression of what the pet
//    conversation is doing (thinking, speaking, waiting on an approval, a
//    failed turn) and resting while do not disturb runs.
//  - Drag the OS window with a small movement threshold (rAF-throttled),
//    converting the pointer's CSS-pixel deltas to the desktop units every
//    window coordinate uses (points on macOS, physical pixels elsewhere);
//    a flick throws it, and the resting spot persists into PetSettings.
//  - Follow pet-settings writes made in the main window (size, gaze,
//    click-through), so this long-lived webview never runs on the copy it
//    booted with.
//  - A tap plays a local flourish and opens or collapses the pet card;
//    right-click opens the native menu.
//  - Show what is unread in the pet conversation: a count badge on the figure
//    and the latest message's bubble in the headroom above it.

"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"
import { usePetSettingsView } from "@/lib/pet/settings"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"
import { usePetAnimationState } from "@/hooks/pet/use-pet-animation-state"
import { usePetFigureExpression } from "@/hooks/pet/use-pet-figure-expression"
import { usePetDnd } from "@/hooks/pet/use-pet-dnd"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { usePetLookTarget } from "@/hooks/pet/use-pet-look-target"
import { usePetLocomotion } from "@/hooks/pet/use-pet-locomotion"
import { usePetDragGesture } from "@/hooks/pet/use-pet-drag-gesture"
import { usePetStore } from "@/stores/pet/pet-store"
import { startFigureBridge, type FigureBridge } from "@/lib/pet/figure/bridge"
import type { PetFigureActivity } from "@/lib/pet/figure/activity"
import { showPetFigureMenu } from "@/lib/pet/figure/context-menu"
import { hideDesktopPetWindow, moveDesktopPetBy } from "@/lib/pet/commands"
import { startPetSettingsFollower, updateDesktopPetSettings } from "@/lib/pet/settings-sync"
import { scheduleOverlayWindowReveal } from "@/lib/tauri/overlay-reveal"
import {
  getPetWindowPosition,
  getPetWorkArea,
  onPetResume,
  onPetSuspend,
  onPetWorkAreaChanged,
  setPetWindowPosition,
} from "@/lib/tauri/pet-window"
import { MIN_THROW_SPEED, resolveCssToDesktopScale } from "@/lib/pet/overlay-geometry"
import { isMacOs } from "@/lib/platform/os"
import { LIVE2D_ONE_SHOT_HOLD_MS } from "@/lib/pet/live2d/constants"
import { reactionForZone, resolveHitZone } from "@/lib/pet/interaction/hit-zones"
import { PetRenderer } from "./pet-renderer"
import { PetFigureBadge, PetFigureBubble } from "./pet-figure-unread"

/** The figure's accessible name for what the pet conversation is doing. */
const FIGURE_LABEL = {
  idle: "label",
  thinking: "labelThinking",
  speaking: "labelSpeaking",
  waiting: "labelWaiting",
  error: "labelError",
  listening: "labelListening",
  "needs-you": "labelNeedsYou",
  review: "labelReview",
  working: "labelWorking",
} as const satisfies Record<PetFigureActivity, string>

/** Keyboard nudge, in CSS pixels; Shift moves farther. */
const KEY_STEP = 16
const KEY_STEP_LARGE = 48

export function PetOverlayView() {
  const t = useTranslations("pet.figure")
  const settings = usePetSettingsView((s) => s)
  const pet: PetSettings = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const desktopPet = pet.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  const size = desktopPet.size ?? DEFAULT_PET_DESKTOP_OVERLAY.size

  const figure = usePetStore((s) => s.figure)
  const selection = figure?.look.selection ?? { skinId: "svg" as const }
  const dnd = usePetDnd(figure?.dndUntil)

  const osReduced = usePrefersReducedMotion()
  const reduced = pet.motion === "reduced" || (pet.motion === "auto" && Boolean(osReduced))

  // The expression follows the pet conversation. Do not disturb rests the
  // figure: no idle motion, no gaze. What the person does to it (a drag, a
  // tap's flourish) still shows.
  const expression = usePetFigureExpression(figure, dnd.active)
  const { state, oneShot } = usePetAnimationState(
    expression.state,
    reduced,
    // Cubism motions run longer than the SVG specs — hold shots so they finish.
    selection.skinId === "live2d" ? { holdFloorMs: LIVE2D_ONE_SHOT_HOLD_MS } : {}
  )
  const hidden = useDocumentHidden()
  const [dragging, setDragging] = useState(false)
  // Native hide/show signal from Rust (`pet://suspend` / `pet://resume`): a
  // hidden Tauri window does NOT reliably flip `document.hidden`, so without
  // this the ticker/rAF loops kept burning CPU behind a hidden figure.
  const [nativeSuspended, setNativeSuspended] = useState(false)
  const mountedRef = useRef(true)
  const nativeSuspendedRef = useRef(false)
  const suspendEpochRef = useRef(0)
  // Track whether `pet://suspend` arrived before a resumed reveal finished so
  // re-opening a hide-before-first-paint window can still finish reveal/resize.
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
    // A monitor or work-area change can leave the figure off screen: clamp
    // it back in (a zero nudge clamps and persists).
    const offWorkArea = onPetWorkAreaChanged(() => {
      if (!nativeSuspendedRef.current) void moveDesktopPetBy(0, 0)
    })
    return () => {
      offSuspend()
      offResume()
      offWorkArea()
    }
  }, [])
  // The native cursor is in desktop units, so the figure's box must be too:
  // the window's CSS-pixel screen origin converted to desktop units
  // (unchanged on macOS, where both are points; times this webview's pixel
  // ratio elsewhere), plus the box's inset (it is centered horizontally and
  // bottom-anchored inside the window).
  const lookTarget = usePetLookTarget({
    enabled: pet.gazeFollowing !== false && !reduced && !dnd.active,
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

  // Paint through to the desktop while this window is mounted.
  useEffect(() => {
    const root = document.documentElement
    root.dataset.petOverlay = "1"
    return () => {
      delete root.dataset.petOverlay
    }
  }, [])

  // This webview lives as long as the figure does (hide/show reuses it), so
  // it follows the main window's pet-settings writes instead of rendering the
  // size / gaze / click-through it booted with.
  useEffect(() => startPetSettingsFollower(), [])

  // Reveal the window only AFTER the first painted frame. Rust creates it
  // `visible(false)` and does not show it on open — see
  // `lib/tauri/overlay-reveal.ts` for the Windows transparency rationale.
  // No focus: the figure must never steal it.
  useEffect(() => scheduleOverlayWindowReveal(), [])

  // What to draw comes from the main window; the store forgets it when this
  // window goes away so a reopened figure never flashes a stale look.
  const bridgeRef = useRef<FigureBridge | null>(null)
  useEffect(() => {
    const bridge = startFigureBridge({
      onSnapshot: (snapshot) => usePetStore.getState().setFigure(snapshot),
    })
    bridgeRef.current = bridge
    return () => {
      bridgeRef.current = null
      bridge.dispose()
      usePetStore.getState().reset()
    }
  }, [])

  const openMenu = () => {
    if (!mountedRef.current || nativeSuspendedRef.current) return
    void showPetFigureMenu(
      dnd.active,
      {
        card: t("menu.card"),
        dnd: t("menu.dnd"),
        dndEnd: t("menu.dndEnd"),
        dndPresets: {
          halfHour: t("menu.dndPresets.halfHour"),
          hour: t("menu.dndPresets.hour"),
          twoHours: t("menu.dndPresets.twoHours"),
          fourHours: t("menu.dndPresets.fourHours"),
        },
        hide: t("menu.hide"),
        settings: t("menu.settings"),
      },
      {
        openCard: () => bridgeRef.current?.openCard(),
        startDnd: (durationMs) => bridgeRef.current?.requestDnd({ action: "start", durationMs }),
        endDnd: () => bridgeRef.current?.requestDnd({ action: "end" }),
        hide: () => void hideDesktopPetWindow(),
        openSettings: () => bridgeRef.current?.openSettings(),
      }
    )
  }

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    openMenu()
  }

  // Keyboard fallback when focus reaches the figure: Enter/Space opens the
  // menu; Arrow keys nudge the window, clamped to the work area and persisted.
  const handlePetKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault()
      openMenu()
      return
    }
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0
    if (dx === 0 && dy === 0) return
    e.preventDefault()
    if (!mountedRef.current || nativeSuspendedRef.current) return
    void moveDesktopPetBy(dx, dy)
  }

  // Persist the resting position back into PetSettings, merged into the
  // freshly persisted record by the main window: `save` replaces
  // `petSettings` whole, so a snapshot here would revert its changes.
  const persistRef = useRef(async (x: number, y: number) => {
    await updateDesktopPetSettings(
      () => ({ position: { x, y, space: "desktop" } }),
      DEFAULT_PET_DESKTOP_OVERLAY
    )
  })
  const persist = (x: number, y: number) => {
    void persistRef
      .current(x, y)
      .catch((error) => console.warn("pet figure position could not be saved", error))
  }

  const { locomotion, beginThrow, cancelThrow } = usePetLocomotion({
    enabled: !reduced,
    petSize: size,
    onSettle: persist,
    // A throw landing plays the impact squash + dust locally.
    onLand: () => usePetStore.getState().enqueueOneShot("land"),
  })

  const finishDragRef = useRef<
    (x: number, y: number, vx: number, vy: number, scale: number) => void
  >(() => {})
  useEffect(() => {
    finishDragRef.current = (x, y, vx, vy, scale) => {
      // The throw threshold is a feel, measured in CSS px/s so it does not
      // change with the display; the physics runs in desktop units.
      if (!reduced && Math.hypot(vx, vy) >= MIN_THROW_SPEED) {
        beginThrow(x, y, vx * scale, vy * scale)
      } else {
        // A placement: apply the final drop coordinates to the OS window too
        // (pointer-up cancels any un-flushed rAF move), then persist it.
        void setPetWindowPosition(x, y)
        persist(x, y)
      }
    }
  })

  // Drag the OS window: the click-vs-drag threshold and release-velocity
  // sampling live in the shared gesture hook; this view only owns what
  // "moving" means here — the window's own screen origin, fetched async on
  // pointerdown since drag deltas must apply relative to it once it lands.
  //
  // Units: the gesture reports CSS-pixel deltas (pointer `screenX`/`screenY`)
  // while the window origin and every position command are desktop units
  // (points on macOS, physical pixels elsewhere). The scale is captured with
  // the origin (the work area's factor, else 1 on macOS / this webview's pixel
  // ratio elsewhere).
  const dragGesture = usePetDragGesture({
    onDragStart: () => setDragging(true),
    onDragMove: (dx, dy) => {
      const o = originRef.current
      if (!o || o.cancelled) return
      if (o.winX == null || o.winY == null) {
        // Origin IPC is still in flight: remember the latest delta so it
        // replays as soon as the starting window position resolves.
        o.pendingMove = { dx, dy }
        return
      }
      void setPetWindowPosition(o.winX + dx * o.scale, o.winY + dy * o.scale)
    },
    onRelease: ({ wasDrag, dx, dy, vx, vy, event }) => {
      const o = originRef.current
      originRef.current = null
      if (wasDrag) {
        setDragging(false)
        if (o && !o.cancelled) {
          if (o.winX != null && o.winY != null) {
            finishDragRef.current(o.winX + dx * o.scale, o.winY + dy * o.scale, vx, vy, o.scale)
          } else {
            // Fast drag finished before the initial geometry promise resolved:
            // stash the release so the async continuation replays it.
            o.pendingRelease = { dx, dy, vx, vy }
          }
        }
        return
      }
      if (o) o.cancelled = true
      // A tap resolves the touched body zone → a zone-specific flourish
      // (head=love, belly=happy, tail=surprised, body=petted).
      const rect = (event.currentTarget as Element).getBoundingClientRect()
      const zone = resolveHitZone(
        event.clientX - rect.left,
        event.clientY - rect.top,
        rect.width || size,
        locomotion.facing
      )
      usePetStore.getState().enqueueOneShot(reactionForZone(zone))
      // A tap is how the person talks to the pet: it opens the pet card, and
      // collapses it when it shows (ADR-0273 §4).
      bridgeRef.current?.toggleCard()
    },
    onCancel: ({ wasDrag }) => {
      if (wasDrag) setDragging(false)
      if (originRef.current) originRef.current.cancelled = true
      originRef.current = null
    },
  })

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return // left button only; right-click stays free for the menu
    // Grabbing the figure mid-flight catches it.
    cancelThrow()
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

  return (
    <div
      data-testid="pet-overlay-root"
      data-pet-overlay-root
      onContextMenu={handleContextMenu}
      // Bottom-anchored so the figure's feet sit on the window bottom — the
      // ground math rests the window bottom on the work-area bottom.
      className="relative flex h-screen w-screen select-none flex-col items-center justify-end overflow-hidden bg-transparent"
    >
      {figure ? (
        <PetFigureBubble
          unread={figure.unread}
          resting={dnd.active}
          onOpen={() => bridgeRef.current?.openCard()}
        />
      ) : null}
      {figure ? (
        <div
          data-testid="pet-overlay-pet"
          data-dnd={dnd.active ? "on" : undefined}
          role="img"
          tabIndex={0}
          aria-label={dnd.active ? t("labelResting") : t(FIGURE_LABEL[figure.activity])}
          className="relative shrink-0 cursor-grab touch-none rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          style={containerStyle}
          onKeyDown={handlePetKeyDown}
          onPointerDown={handlePointerDown}
          onPointerMove={dragGesture.onPointerMove}
          onPointerUp={dragGesture.onPointerUp}
          onPointerCancel={dragGesture.onPointerCancel}
          onLostPointerCapture={handleLostPointerCapture}
        >
          <PetRenderer
            bones={figure.look.bones}
            state={state}
            oneShot={oneShot}
            reducedMotion={reduced}
            size={size}
            selection={selection}
            renderPriority="interactive"
            lookTarget={lookTarget}
            speaking={expression.speaking}
            lowPower={pet.lowPower}
            locomotion={locomotion}
            held={dragging}
            // Pause idle micro-motion while hidden (document OR native
            // window), or click-through (a figure the user can't touch
            // doesn't need to keep breathing). Do not disturb holds it still
            // too, except while the person holds it or a flourish they caused
            // is playing.
            paused={
              hidden ||
              nativeSuspended ||
              desktopPet.clickThrough ||
              (dnd.active && !dragging && oneShot === null)
            }
          />
          <PetFigureBadge count={figure.unread.count} />
        </div>
      ) : null}
    </div>
  )
}
