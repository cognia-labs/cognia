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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { usePetReducedMotion } from "@/hooks/pet/use-pet-reduced-motion"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
  type PetHitTest,
  type PetHitZone,
  type PetSkinCapabilities,
} from "@cognia/plugin-contract/types/pet/index"
import { usePetAnimationState } from "@/hooks/pet/use-pet-animation-state"
import { usePetFigureExpression } from "@/hooks/pet/use-pet-figure-expression"
import { usePetDnd } from "@/hooks/pet/use-pet-dnd"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { usePetLookTarget } from "@/hooks/pet/use-pet-look-target"
import { usePetLocomotion } from "@/hooks/pet/use-pet-locomotion"
import { usePetDragGesture } from "@/hooks/pet/use-pet-drag-gesture"
import { usePetStore, type PetActionName } from "@/stores/pet/pet-store"
import { startFigureBridge, type FigureBridge } from "@/lib/pet/figure/bridge"
import type { PetFigureActivity } from "@/lib/pet/figure/activity"
import { showPetFigureMenu } from "@/lib/pet/figure/context-menu"
import { hideDesktopPetWindow, moveDesktopPetBy } from "@/lib/pet/commands"
import { followPetPresentation, savePetRestingPosition } from "@/lib/pet/settings-sync"
import { scheduleOverlayWindowReveal } from "@/lib/tauri/overlay-reveal"
import {
  type PetPositionSample,
  getPetWindowPosition,
  getPetWorkArea,
  onPetResume,
  onPetPositionReset,
  onPetSuspend,
  onPetWorkAreaChanged,
  setPetWindowPosition,
} from "@/lib/tauri/pet-window"
import { MIN_THROW_SPEED, resolveCssToDesktopScale } from "@/lib/pet/overlay-geometry"
import { isMacOs } from "@/lib/platform/os"
import { PET_SKIN_CAPABILITIES, petSkinAssetKey, petOneShotsFor } from "@/lib/pet/skin-governance"
import { reactionForZone, resolveSvgHit } from "@/lib/pet/interaction/hit-zones"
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
  commanding: "labelCommanding",
  searching: "labelSearching",
  editing: "labelEditing",
  testing: "labelTesting",
  "using-tool": "labelUsingTool",
} as const satisfies Record<PetFigureActivity, string>

/** Keyboard nudge, in CSS pixels; Shift moves farther. */
const KEY_STEP = 16
const KEY_STEP_LARGE = 48

export function PetOverlayView() {
  const t = useTranslations("pet.figure")
  const [presentation, setPresentation] = useState<PetSettings>()
  const ready = presentation !== undefined
  const pet = presentation ?? DEFAULT_PET_SETTINGS
  const desktopPet = pet.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  const size = desktopPet.size ?? DEFAULT_PET_DESKTOP_OVERLAY.size

  const figure = usePetStore((s) => (ready ? s.figure : null))
  const selection = figure?.look.selection ?? { skinId: "svg" as const }
  const dnd = usePetDnd(figure?.dndUntil)
  const assetKey = petSkinAssetKey(selection)
  const [reported, setReported] = useState<{ key: string; capabilities: PetSkinCapabilities }>()
  const capabilities =
    reported?.key === assetKey
      ? reported.capabilities
      : selection.skinId === "svg"
        ? PET_SKIN_CAPABILITIES.svg
        : undefined
  const actions = capabilities ? petOneShotsFor(capabilities) : []
  const reduced = usePetReducedMotion(pet.motion)

  // The expression follows the pet conversation. Do not disturb rests the
  // figure: no idle motion, no gaze. What the person does to it (a drag, a
  // tap's flourish) still shows.
  const expression = usePetFigureExpression(figure, dnd.active, actions.includes("wave"))
  const hidden = useDocumentHidden()
  const [dragging, setDragging] = useState(false)
  // Native hide/show signal from Rust (`pet://suspend` / `pet://resume`): a
  // hidden Tauri window does NOT reliably flip `document.hidden`, so without
  // this the ticker/rAF loops kept burning CPU behind a hidden figure.
  const [nativeSuspended, setNativeSuspended] = useState(false)
  const { state, oneShot, walking, onActionEnd } = usePetAnimationState(expression.state, reduced, {
    speaking: expression.speaking,
    suspended: hidden || nativeSuspended || dragging || !!desktopPet.clickThrough || !figure,
  })
  const gesturesEnabled =
    !reduced &&
    state !== "waiting" &&
    state !== "error" &&
    !hidden &&
    !nativeSuspended &&
    !desktopPet.clickThrough
  const touch = useRef({ key: assetKey, cooldown: 0, next: 0 })
  const onCapabilitiesChange = useCallback(
    (capabilities: PetSkinCapabilities, cooldown = 0) => {
      if (touch.current.key !== assetKey || touch.current.cooldown !== cooldown) {
        touch.current = { key: assetKey, cooldown, next: 0 }
      }
      setReported({ key: assetKey, capabilities })
    },
    [assetKey]
  )
  const mountedRef = useRef(true)
  const nativeSuspendedRef = useRef(false)
  // Track whether `pet://suspend` arrived before a resumed reveal finished so
  // re-opening a hide-before-first-paint window can still finish reveal/resize.
  const needsRevealOnResumeRef = useRef(false)
  const resumeRevealCancelRef = useRef<(() => void) | null>(null)
  const dragSeqRef = useRef(0)
  const hitTest = useRef<PetHitTest | null>(null)
  const onHitTestChange = useCallback((test: PetHitTest | null) => {
    hitTest.current = test
  }, [])
  const originRef = useRef<{
    pointerId: number
    zone: PetHitZone
    sample: PetPositionSample | null
    scale: number
    pendingMove: { dx: number; dy: number } | null
    pendingRelease: { dx: number; dy: number; vx: number; vy: number } | null
  } | null>(null)
  const cancelDrag = useCallback(() => {
    dragSeqRef.current += 1
    originRef.current = null
    setDragging(false)
  }, [setDragging])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      resumeRevealCancelRef.current?.()
      resumeRevealCancelRef.current = null
    }
  }, [])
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
  useEffect(() => followPetPresentation(setPresentation), [])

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
  useEffect(() => {
    bridgeRef.current?.setHidden(hidden)
  }, [hidden])

  const openMenu = () => {
    if (!mountedRef.current || nativeSuspendedRef.current) return
    const gestures: PetActionName[] = [...actions]
    if (capabilities?.walking) gestures.push("runLeft", "runRight")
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
        interact: gesturesEnabled
          ? {
              label: t("menu.interact"),
              choices: gestures.map((id) => ({
                id,
                text: t(`menu.gestures.${id}`),
                action: () => {
                  const current = usePetStore.getState()
                  if (
                    current.figure?.characterId === figure?.characterId &&
                    current.figure &&
                    petSkinAssetKey(current.figure.look.selection) === assetKey
                  )
                    current.enqueueOneShot(id)
                },
              })),
            }
          : undefined,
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
    void moveDesktopPetBy(dx, dy, size).then((moved) => {
      if (
        moved &&
        dx &&
        gesturesEnabled &&
        capabilities?.walking &&
        mountedRef.current &&
        !nativeSuspendedRef.current &&
        usePetStore.getState().figure === figure
      )
        usePetStore.getState().enqueueOneShot(dx < 0 ? "runLeft" : "runRight")
    })
  }

  const persist = (x: number, y: number, positionGeneration: number) => {
    void savePetRestingPosition({ x, y, positionGeneration }).catch((error) =>
      console.warn("pet figure position could not be saved", error)
    )
  }

  const { locomotion, beginThrow, cancelThrow } = usePetLocomotion({
    enabled: Boolean(figure) && !reduced && !hidden && !nativeSuspended && !desktopPet.clickThrough,
    petSize: size,
    onSettle: persist,
    // A throw landing plays the impact squash + dust locally.
    onLand: actions.includes("land")
      ? () => usePetStore.getState().enqueueOneShot("land", "landing")
      : undefined,
  })

  const cancelGesture = useCallback(() => {
    cancelDrag()
    cancelThrow()
  }, [cancelDrag, cancelThrow])
  const interactive = !!figure && !hidden && !desktopPet.clickThrough
  useLayoutEffect(() => {
    if (!interactive) return
    touch.current.next = 0
    return cancelGesture
  }, [cancelGesture, interactive, size, figure?.characterId, assetKey])

  useEffect(() => {
    const offReset = onPetPositionReset(cancelGesture)
    const offSuspend = onPetSuspend(() => {
      nativeSuspendedRef.current = true
      cancelGesture()
      needsRevealOnResumeRef.current = true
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
      cancelThrow()
      if (ready && !nativeSuspendedRef.current && !originRef.current)
        void moveDesktopPetBy(0, 0, size)
    })
    return () => {
      offReset()
      offSuspend()
      offResume()
      offWorkArea()
    }
  }, [cancelThrow, cancelGesture, ready, size])

  // The native cursor is in desktop units, so the figure's box must be too:
  // the window's CSS-pixel screen origin converted to desktop units
  // (unchanged on macOS, where both are points; times this webview's pixel
  // ratio elsewhere), plus the box's inset (it is centered horizontally and
  // bottom-anchored inside the window).
  const lookTarget = usePetLookTarget({
    enabled:
      Boolean(figure) &&
      !!capabilities?.gaze &&
      pet.gazeFollowing !== false &&
      !reduced &&
      !dnd.active &&
      !dragging &&
      !oneShot &&
      !walking &&
      state === "idle" &&
      locomotion.mode === "resting",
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

  const finishDragRef = useRef<typeof beginThrow>(() => {})
  useEffect(() => {
    finishDragRef.current = (x, y, vx, vy, generation) => {
      if (hidden || nativeSuspended || desktopPet.clickThrough || !figure) return
      if (!reduced && Math.hypot(vx, vy) >= MIN_THROW_SPEED) {
        beginThrow(x, y, vx, vy, generation)
        return
      }
      const seq = dragSeqRef.current
      const left = Math.round(x)
      const top = Math.round(y)
      void setPetWindowPosition(left, top, generation).then((moved) => {
        if (moved && mountedRef.current && seq === dragSeqRef.current) {
          persist(left, top, generation)
        }
      })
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
    onDragStart: () => setDragging(originRef.current !== null),
    onDragMove: (dx, dy) => {
      const o = originRef.current
      if (!o) return
      if (!o.sample) {
        // Origin IPC is still in flight: remember the latest delta so it
        // replays as soon as the starting window position resolves.
        o.pendingMove = { dx, dy }
        return
      }
      void setPetWindowPosition(
        o.sample.x + dx * o.scale,
        o.sample.y + dy * o.scale,
        o.sample.positionGeneration
      )
    },
    onRelease: ({ wasDrag, dx, dy, vx, vy }) => {
      const o = originRef.current
      originRef.current = null
      if (wasDrag) {
        setDragging(false)
        if (o) {
          if (o.sample) {
            finishDragRef.current(
              o.sample.x + dx * o.scale,
              o.sample.y + dy * o.scale,
              vx,
              vy,
              o.sample.positionGeneration
            )
          } else {
            // Fast drag finished before the initial geometry promise resolved:
            // stash the release so the async continuation replays it.
            o.pendingRelease = { dx, dy, vx, vy }
          }
        }
        return
      }
      if (!o) return
      const reaction = gesturesEnabled && reactionForZone(o.zone, actions)
      const now = performance.now()
      if (reaction && (touch.current.key !== assetKey || now >= touch.current.next)) {
        usePetStore.getState().enqueueOneShot(reaction)
        touch.current.next = now + touch.current.cooldown
      }
      // A tap is how the person talks to the pet: it opens the pet card, and
      // collapses it when it shows (ADR-0273 §4).
      bridgeRef.current?.toggleCard()
    },
    onCancel: cancelDrag,
  })

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return // left button only; right-click stays free for the menu
    const rect = e.currentTarget.getBoundingClientRect()
    const zone = hitTest.current
      ? hitTest.current(
          (e.clientX - rect.left) / (rect.width || size),
          (e.clientY - rect.top) / (rect.height || size)
        )
      : resolveSvgHit(e.target as Element)
    if (!zone) return
    // Grabbing the figure mid-flight catches it.
    cancelThrow()
    const seq = ++dragSeqRef.current
    const origin = {
      pointerId: e.pointerId,
      zone,
      sample: null as PetPositionSample | null,
      scale: resolveCssToDesktopScale(null, window.devicePixelRatio, isMacOs()),
      pendingMove: null as { dx: number; dy: number } | null,
      pendingRelease: null as { dx: number; dy: number; vx: number; vy: number } | null,
    }
    originRef.current = origin
    void (async () => {
      const winPos = await getPetWindowPosition()
      const workArea = winPos ? await getPetWorkArea() : null
      if (
        !winPos ||
        !mountedRef.current ||
        nativeSuspendedRef.current ||
        dragSeqRef.current !== seq
      ) {
        return
      }
      origin.sample = winPos
      origin.scale = resolveCssToDesktopScale(
        workArea?.scaleFactor,
        window.devicePixelRatio,
        isMacOs()
      )
      if (origin.pendingRelease) {
        const r = origin.pendingRelease
        origin.pendingRelease = null
        finishDragRef.current(
          winPos.x + r.dx * origin.scale,
          winPos.y + r.dy * origin.scale,
          r.vx,
          r.vy,
          winPos.positionGeneration
        )
        return
      }
      if (origin.pendingMove && originRef.current === origin) {
        const m = origin.pendingMove
        origin.pendingMove = null
        void setPetWindowPosition(
          winPos.x + m.dx * origin.scale,
          winPos.y + m.dy * origin.scale,
          winPos.positionGeneration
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
          onOpen={() => bridgeRef.current?.openCard(figure.unread.target)}
        />
      ) : null}
      {figure ? (
        <div className="relative shrink-0">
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
              onActionEnd={onActionEnd}
              onHitTestChange={onHitTestChange}
              onCapabilitiesChange={onCapabilitiesChange}
              activity={dnd.active ? undefined : figure.activity}
              motionPreference={pet.motion}
              reducedMotion={reduced}
              size={size}
              selection={selection}
              renderPriority="interactive"
              lookTarget={lookTarget}
              speaking={expression.speaking}
              lowPower={pet.lowPower}
              locomotion={walking ? { mode: "walking", facing: walking } : locomotion}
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
                (dnd.active && !dragging && oneShot === null && !walking)
              }
            />
          </div>
          <PetFigureBadge
            count={figure.unread.count}
            onOpen={() => bridgeRef.current?.openCard(figure.unread.target)}
          />
        </div>
      ) : null}
    </div>
  )
}
