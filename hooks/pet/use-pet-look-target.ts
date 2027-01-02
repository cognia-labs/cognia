"use client"

import { useEffect, useRef, useState } from "react"
import { getPetCursorPosition } from "@/lib/tauri/pet-window"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import type { PetLookTarget } from "@cognia/plugin-contract/types/pet/index"

export interface PetLookBounds {
  left: number
  top: number
  width: number
  height: number
}

export interface UsePetLookTargetOptions {
  enabled: boolean
  /** Use the Tauri global cursor command instead of page-local pointer events. */
  native: boolean
  suspended?: boolean
  getBounds: () => PetLookBounds
}

const POLL_MS = 100
const STALE_MS = 2_000

function normalizeTarget(
  x: number,
  y: number,
  bounds: PetLookBounds,
  source: PetLookTarget["source"]
): PetLookTarget {
  const dx = x - bounds.left - bounds.width / 2
  const dy = y - bounds.top - bounds.height / 2
  const radius = Math.max(1, Math.min(bounds.width, bounds.height) / 2, Math.hypot(dx, dy))
  return {
    x: dx / radius,
    y: dy / radius,
    updatedAt: Date.now(),
    source,
  }
}

/** Local-only gaze source with a hard 10 Hz native polling ceiling. */
export function usePetLookTarget(options: UsePetLookTargetOptions): PetLookTarget | null {
  const [target, setTarget] = useState<PetLookTarget | null>(null)
  const boundsRef = useRef(options.getBounds)
  useEffect(() => {
    boundsRef.current = options.getBounds
  }, [options.getBounds])

  useEffect(() => {
    if (!options.enabled || options.suspended) return
    const runtime = getPetSkinRuntime()
    let current: PetLookTarget | null = null
    let staleTimer: number | null = null
    let expiresAt = 0
    let releaseStaleTimer: (() => void) | null = null
    const clear = () => {
      if (staleTimer !== null) window.clearTimeout(staleTimer)
      releaseStaleTimer?.()
      releaseStaleTimer = null
      staleTimer = null
      current = null
      setTarget(null)
    }
    const expire = () => {
      const remaining = expiresAt - Date.now()
      if (remaining > 0) staleTimer = window.setTimeout(expire, remaining)
      else clear()
    }
    const update = (x: number, y: number, source: PetLookTarget["source"]) => {
      const next = normalizeTarget(x, y, boundsRef.current(), source)
      if (current?.x !== next.x || current.y !== next.y) {
        current = next
        setTarget(next)
      }
      expiresAt = next.updatedAt + STALE_MS
      if (staleTimer === null) {
        releaseStaleTimer = runtime.track("timers")
        staleTimer = window.setTimeout(expire, STALE_MS)
      }
    }

    if (!options.native) {
      const onPointerMove = (event: PointerEvent) => update(event.clientX, event.clientY, "window")
      window.addEventListener("pointermove", onPointerMove)
      return () => {
        window.removeEventListener("pointermove", onPointerMove)
        clear()
      }
    }

    let disposed = false
    let polling = false
    const poll = async () => {
      if (polling || disposed) return
      polling = true
      try {
        const cursor = await getPetCursorPosition()
        if (!disposed && cursor) update(cursor.x, cursor.y, "screen")
      } finally {
        polling = false
      }
    }
    void poll()
    const releasePollTimer = runtime.track("timers")
    const interval = window.setInterval(() => void poll(), POLL_MS)
    return () => {
      disposed = true
      window.clearInterval(interval)
      releasePollTimer()
      clear()
    }
  }, [options.enabled, options.native, options.suspended])

  if (!options.enabled || options.suspended) return null
  return target
}
