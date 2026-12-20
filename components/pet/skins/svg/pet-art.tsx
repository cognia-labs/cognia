import { useLayoutEffect, useRef, type ReactNode } from "react"
import type { PetSpecies, PetHat } from "@cognia/plugin-contract/types/pet/index"
import { jointTracks, rotor, type PetPose, type JointName } from "@/lib/pet/animation/joint-spec"
import type { ShadeIds } from "./pet-body"

export const ink = "#353049"

export interface ArtProps {
  /** Primary coat, light markings and deep accent from the saved palette. */
  p: string
  s: string
  a: string
  ids: ShadeIds
  face: ReactNode
  hat: ReactNode
}

/** Pivots are in the drawing's 100-unit coordinate space, including for nested joints. */
export function Joint({
  part,
  x,
  y,
  children,
}: {
  part: JointName
  x: number
  y: number
  children: ReactNode
}) {
  return (
    <g data-joint={part} style={{ transformOrigin: `${x}px ${y}px`, transformBox: "view-box" }}>
      {children}
    </g>
  )
}

/** Silhouettes share the same light source without filters or per-part gradients. */
export function Shell({
  d,
  fill,
  ids,
  part,
}: {
  d: string
  fill: string
  ids: ShadeIds
  part?: string
}) {
  return (
    <>
      <path data-pet-part={part} d={d} fill={fill} />
      <path d={d} fill={`url(#${ids.shade})`} />
      <path d={d} fill={`url(#${ids.shine})`} />
      <path
        d={d}
        fill="none"
        stroke={ink}
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </>
  )
}

// Mirror the paths inside the right joint so both pivots remain in world coordinates.
export function Pair({
  part,
  x,
  y,
  children,
}: {
  part: "wing" | "arm" | "foot" | "ear"
  x: number
  y: number
  children: ReactNode
}) {
  return (
    <>
      <Joint part={`${part}L`} x={x} y={y}>
        {children}
      </Joint>
      <Joint part={`${part}R`} x={100 - x} y={y}>
        <g transform="translate(100 0) scale(-1 1)">{children}</g>
      </Joint>
    </>
  )
}

export interface ArtMotion {
  pose: PetPose
  durationSec: number
  loop: boolean
}

// Play transforms on the browser timeline. React never advances a limb by
// setting state per frame. Only sample an outgoing pose at interruption, in
// one read batch before any writes, so a wave can ease back into a walk.
export function useArtMotion(species: PetSpecies, hat: PetHat, motion?: ArtMotion) {
  const body = useRef<SVGGElement>(null)
  const previous = useRef(new Map<SVGGElement, string>())
  const { pose, durationSec, loop } = motion ?? {}
  useLayoutEffect(() => {
    const root = body.current
    const from = previous.current
    previous.current = new Map()
    if (!root || !pose || !durationSec || typeof root.animate !== "function") return
    const tracks = jointTracks(species, pose)
    const duration = durationSec * 1000 * (pose === "walking" || pose === "climbing" ? 2 : 1)
    const elements = root.querySelectorAll<SVGGElement>("[data-joint]")
    const active: Animation[] = []
    for (const el of elements) {
      const name = el.dataset.joint as JointName
      const frames = name === "rotor" ? rotor : tracks[name]
      if (frames) {
        active.push(
          el.animate(
            frames.map(({ angle, x, y, sx, sy }) => ({
              transform: `translate(${x}px,${y}px) rotate(${angle}deg) scale(${sx},${sy})`,
              easing: "ease-in-out",
            })),
            { duration, iterations: loop ? Infinity : 1 }
          )
        )
      }
      // Add the residual offset once, outside the loop. Otherwise the pose
      // we interrupted would flash back at the start of each new stride.
      const offset = from.get(el)
      if (offset)
        active.push(
          el.animate([{ transform: offset }, { transform: "none" }], {
            duration: Math.min(135, duration * 0.24),
            easing: "ease-out",
            composite: "add",
          })
        )
    }
    return () => {
      for (const el of elements) {
        const transform = getComputedStyle(el).transform
        if (transform && transform !== "none") previous.current.set(el, transform)
      }
      for (const animation of active) animation.cancel()
    }
  }, [species, hat, pose, durationSec, loop])
  return body
}
