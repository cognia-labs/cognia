// Render-skin interface: the seam every renderer family (SVG, Live2D, Sprite v2,
// media packs) implements, so the pet figure drives one contract whatever
// draws it (ADR-0273).

import type { ReactNode } from "react"
import type { PetBones } from "./bones"
import type { PetOneShot, PetVisualState } from "./visual-state"

/** Horizontal facing of the pet (the direction of its last throw). */
export type PetFacing = "left" | "right"

/** Renderer families supported by the desktop-pet subsystem. */
export type PetSkinId = "svg" | "live2d" | "sprite-v2" | "media"

/** Durable asset selection resolved before a skin is asked to render. */
export type PetSkinSelection =
  | { skinId: "svg" }
  | { skinId: "live2d"; modelId: string }
  | { skinId: "sprite-v2"; packId: string }
  | { skinId: "media"; packId: string }

/** Expensive renderer budget assigned by the per-WebView skin runtime. */
export type PetRenderMode = "live" | "snapshot" | "placeholder"

/** Normalized pointer target. Values are clamped to the render box. */
export interface PetLookTarget {
  x: number
  y: number
  /** Epoch milliseconds of the most recent pointer sample. */
  updatedAt: number
  source: "window" | "screen"
}

/** Stable capability vocabulary shared by every renderer family. */
export interface PetSkinCapabilities {
  semanticStates: boolean
  oneShots: boolean
  locomotion: boolean
  facing: boolean
  heldPose: boolean
  speaking: boolean
  gaze: boolean
  pause: boolean
  reducedMotion: boolean
  lowPower: boolean
}

export type PetAssetDiagnosticCode =
  | "unknownSkin"
  | "assetMissing"
  | "runtimeUnavailable"
  | "invalidSettings"
  | "missingRequiredResource"
  | "missingOptionalResource"
  | "ambiguousPath"
  | "duplicatePath"
  | "pathTraversal"
  | "corruptTexture"
  | "cubism2Unsupported"
  | "assetTooLarge"
  | "contextLost"
  | "renderFailed"

/** Machine-readable compatibility/recovery finding; UI localizes `code`. */
export interface PetAssetDiagnostic {
  code: PetAssetDiagnosticCode
  severity: "info" | "warning" | "error"
  path?: string
  detail?: string
  recoverable: boolean
}

/**
 * Pet-figure motion descriptor, parallel to (NOT part of) `PetVisualState`:
 * the figure only moves when it is thrown, so skins treat an absent value as
 * "resting, facing right".
 */
export interface PetLocomotion {
  mode: "resting" | "falling"
  facing: PetFacing
}

export interface PetSkinRenderProps {
  bones: PetBones
  state: PetVisualState
  /** Active one-shot, or null when only the resting state animates. */
  oneShot: PetOneShot | null
  /** When true, disable looping motion (reduced-motion / paused). */
  reducedMotion: boolean
  /** Pixel size of the square render box. */
  size: number
  /** Pet-figure motion (a throw's fall + facing). Absent = resting. */
  locomotion?: PetLocomotion
  /** Render a still frame (window hidden). */
  paused?: boolean
  /** The pet is speaking (a reply streams) — skins may animate the mouth. */
  speaking?: boolean
  /** The user is holding/dragging the pet — dangle pose overrides resting. */
  held?: boolean
  /** Resolved asset selection. Legacy callers may omit it and receive SVG. */
  selection?: PetSkinSelection
  /** Whether this surface owns the per-WebView real-time renderer lease. */
  renderMode?: PetRenderMode
  /** Latest normalized gaze sample, when gaze following is enabled. */
  lookTarget?: PetLookTarget | null
  /** Low-power behavior is explicit instead of being read from settings. */
  lowPower?: boolean
}

export interface PetSkin {
  /** Registry key. Built-ins use PetSkinId; plugins may register custom keys. */
  id: string
  capabilities: PetSkinCapabilities
  render(props: PetSkinRenderProps): ReactNode
}
