// Render-skin interface: the seam every renderer family (SVG, Live2D, Sprite v2,
// media packs) implements, so the pet figure drives one contract whatever
// draws it (ADR-0273).

import type { ReactNode } from "react"
import type { PetMotionPreference } from "../agent-config/pet-settings"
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
  walking?: boolean
  actions?: readonly PetOneShot[]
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

/** Walking plays one step. Falling tracks the native throw until landing. */
export interface PetLocomotion {
  mode: "resting" | "falling" | "walking"
  facing: PetFacing
}

export type PetFigureActivity =
  | "idle"
  | "thinking"
  | "speaking"
  | "waiting"
  | "error"
  | "listening"
  | "needs-you"
  | "review"
  | "working"
  | "searching"
  | "commanding"
  | "editing"
  | "testing"
  | "using-tool"

export type PetHitZone = "head" | "body" | "belly" | "tail"
/** Coordinates are normalized to the displayed square. A transparent pixel has no hit. */
export type PetHitTest = (x: number, y: number) => PetHitZone | null

export interface PetPlaybackInfo {
  clip: string
  clipKind?: "pose" | "asset"
  atlasRow?: number
  durationMs?: number
  stillFrame?: number
  substitute?: boolean
  hitZones?: Partial<Record<PetHitZone, readonly number[]>>
}

export interface PetSkinRenderProps {
  onHitTestChange?: (hitTest: PetHitTest | null) => void
  activity?: PetFigureActivity
  motionPreference?: PetMotionPreference
  /** Call once when a one-shot or a walking step ends, including a still substitute. */
  onActionEnd?: () => void
  onCapabilitiesChange?: (capabilities: PetSkinCapabilities, interactionCooldownMs?: number) => void
  onPlaybackChange?: (playback: PetPlaybackInfo) => void
  previewClip?: string
  bones: PetBones
  state: PetVisualState
  /** Walking uses locomotion with a null oneShot and still requires onActionEnd. */
  oneShot: PetOneShot | null
  /** When true, disable looping motion (reduced-motion / paused). */
  reducedMotion: boolean
  /** Pixel size of the square render box. */
  size: number
  /** Absent means resting and facing right. */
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
