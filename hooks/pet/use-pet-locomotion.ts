// The pet figure's physics (ADR-0273): a flick throws the figure window, which
// falls under gravity, bounces off the monitor's sides and lands on the
// work-area floor. Wandering and window climbing are gone; a gentle drag just
// places the window where it is let go.
//
// Units: positions and velocities are desktop units (points on macOS, physical
// pixels elsewhere), the unit `pet_window_set_position` consumes. The window's
// size converts from CSS px by the work area's `scaleFactor`.

"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import type { PetLocomotion } from "@cognia/plugin-contract/types/pet/index"
import { getPetWorkArea, setPetWindowPosition } from "@/lib/tauri/pet-window"
import {
  BALLISTIC_DEFAULTS,
  stepBallistic,
  type BallisticParams,
  type BallisticState,
} from "@/lib/pet/behavior/ballistics"
import { onScreenBoundsX, overlayWindowSize, resolveGroundTop } from "@/lib/pet/overlay-geometry"

/** Injectable side effects (defaults are the real implementations). */
export interface PetLocomotionIo {
  getWorkArea: typeof getPetWorkArea
  setPosition: typeof setPetWindowPosition
  now: () => number
  raf: (cb: () => void) => number
  caf: (id: number) => void
}

export interface UsePetLocomotionArgs {
  /** Physics on. Off (reduced motion) a throw just places the window. */
  enabled: boolean
  /** Pet render-box size (CSS px), which sizes the figure window. */
  petSize: number
  /** Called with the resting window position after a throw lands. */
  onSettle?: (x: number, y: number) => void
  /** Called once when a throw lands: the figure plays the landing squash. */
  onLand?: () => void
  io?: Partial<PetLocomotionIo>
}

export interface UsePetLocomotionResult {
  locomotion: PetLocomotion
  /** Throw the window from `(x, y)` at `(vx, vy)` desktop units per second. */
  beginThrow: (x: number, y: number, vx: number, vy: number) => void
  /** Stop a throw in flight (a new drag grabbed the window). */
  cancelThrow: () => void
}

const DEFAULT_IO: PetLocomotionIo = {
  getWorkArea: getPetWorkArea,
  setPosition: setPetWindowPosition,
  now: () => performance.now(),
  raf: (cb) => requestAnimationFrame(() => cb()),
  caf: (id) => cancelAnimationFrame(id),
}

export function usePetLocomotion(args: UsePetLocomotionArgs): UsePetLocomotionResult {
  // The injected io is fixed for the hook's life, like the real one.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const io = useMemo<PetLocomotionIo>(() => ({ ...DEFAULT_IO, ...args.io }), [])
  const argsRef = useRef(args)
  useEffect(() => {
    argsRef.current = args
  })

  const [locomotion, setLocomotion] = useState<PetLocomotion>({
    mode: "resting",
    facing: "right",
  })
  // Bumped by every throw and cancel, so a stale frame or a late work-area
  // answer from an earlier throw stops instead of moving the window.
  const flightRef = useRef(0)
  const rafRef = useRef<number | null>(null)

  const stopFrames = () => {
    if (rafRef.current !== null) {
      io.caf(rafRef.current)
      rafRef.current = null
    }
  }

  useEffect(
    () => () => {
      flightRef.current += 1
      stopFrames()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )

  const cancelThrow = () => {
    flightRef.current += 1
    stopFrames()
    setLocomotion((current) =>
      current.mode === "resting" ? current : { mode: "resting", facing: current.facing }
    )
  }

  const beginThrow = (x: number, y: number, vx: number, vy: number) => {
    const flight = ++flightRef.current
    stopFrames()
    const facing = vx < 0 ? "left" : "right"
    const settle = (rx: number, ry: number, landed: boolean) => {
      setLocomotion({ mode: "resting", facing })
      void io.setPosition(rx, ry)
      argsRef.current.onSettle?.(rx, ry)
      if (landed) argsRef.current.onLand?.()
    }
    if (!argsRef.current.enabled) {
      settle(Math.round(x), Math.round(y), false)
      return
    }
    void io.getWorkArea().then((area) => {
      if (flight !== flightRef.current) return
      if (!area) {
        settle(Math.round(x), Math.round(y), false)
        return
      }
      const scale = area.scaleFactor > 0 ? area.scaleFactor : 1
      const size = overlayWindowSize(argsRef.current.petSize)
      const { minX, maxX } = onScreenBoundsX(area, size.width * scale)
      const params: BallisticParams = {
        ...BALLISTIC_DEFAULTS,
        groundY: Math.max(area.y, resolveGroundTop(area, size.height * scale)),
        minX,
        maxX,
      }
      let state: BallisticState = { x, y, vx, vy, settled: false }
      let last = io.now()
      let sent = { x: Math.round(x), y: Math.round(y) }
      setLocomotion({ mode: "falling", facing })
      const frame = () => {
        if (flight !== flightRef.current) return
        const now = io.now()
        state = stepBallistic(state, now - last, params)
        last = now
        const next = { x: Math.round(state.x), y: Math.round(state.y) }
        if (state.settled) {
          rafRef.current = null
          settle(next.x, next.y, true)
          return
        }
        if (next.x !== sent.x || next.y !== sent.y) {
          sent = next
          void io.setPosition(next.x, next.y)
        }
        rafRef.current = io.raf(frame)
      }
      rafRef.current = io.raf(frame)
    })
  }

  return { locomotion, beginThrow, cancelThrow }
}
