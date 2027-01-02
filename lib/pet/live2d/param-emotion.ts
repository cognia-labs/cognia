// Pure parameter envelopes giving the Live2D skin a visible presence for the
// three most common AI states — thinking / waiting / review — which map to the
// bare Idle motion group on most models (7 of 12 states collapsed to plain
// idle; these are the ones the pet spends whole work sessions in). Values are
// written each frame in `beforeModelUpdate` (after motions, before commit) by
// `use-live2d-param-emotion.ts`, so they win over the idle motion's own values.
// Standard Cubism parameter ids; models lacking one simply ignore the write.

import type { PetVisualState } from "@cognia/plugin-contract/types/pet/index"

export interface ParamWrite {
  id: string
  value: number
}

const TWO_PI = Math.PI * 2

/** States that get a parameter envelope (everything else returns []). */
export const PARAM_EMOTION_STATES: ReadonlySet<PetVisualState> = new Set([
  "thinking",
  "waiting",
  "review",
] as PetVisualState[])

/**
 * Parameter writes for `state` at `elapsedMs` since the state was entered.
 * Deterministic sin envelopes:
 *  - thinking: slow head sway (Z) + eyes scanning side to side — "working".
 *  - waiting: gentle expectant nod bounce (Y) — "ready when you are".
 *  - review: head tilt sweep (X) + eye scan — "reading the output".
 */
export function emotionParamsAt(state: PetVisualState, elapsedMs: number): ParamWrite[] {
  const t = elapsedMs / 1000
  switch (state) {
    case "thinking":
      return [
        { id: "ParamAngleZ", value: Math.sin(t * TWO_PI * 0.25) * 8 },
        { id: "ParamEyeBallX", value: Math.sin(t * TWO_PI * 0.35) * 0.7 },
      ]
    case "waiting":
      return [
        { id: "ParamAngleY", value: Math.sin(t * TWO_PI * 0.9) * 5 },
        { id: "ParamBodyAngleY", value: Math.sin(t * TWO_PI * 0.9) * 3 },
      ]
    case "review":
      return [
        { id: "ParamAngleX", value: Math.sin(t * TWO_PI * 0.15) * 10 },
        { id: "ParamEyeBallX", value: Math.sin(t * TWO_PI * 0.5) * 0.8 },
      ]
    default:
      return []
  }
}

export function stillEmotionParams(state: PetVisualState): ParamWrite[] {
  switch (state) {
    case "thinking":
      return emotionParamsAt(state, 850)
    case "waiting":
      return emotionParamsAt(state, 280)
    case "review":
      return emotionParamsAt(state, 600)
    case "sleeping":
      return [
        { id: "ParamAngleY", value: -14 },
        { id: "ParamAngleZ", value: 7 },
        { id: "ParamEyeLOpen", value: 0 },
        { id: "ParamEyeROpen", value: 0 },
      ]
    case "happy":
      return [
        { id: "ParamAngleY", value: 5 },
        { id: "ParamAngleZ", value: -5 },
        { id: "ParamMouthForm", value: 0.8 },
      ]
    case "error":
      return [
        { id: "ParamAngleY", value: -8 },
        { id: "ParamAngleX", value: -7 },
        { id: "ParamMouthForm", value: -0.7 },
      ]
    case "greeting":
      return [
        { id: "ParamAngleZ", value: -10 },
        { id: "ParamMouthForm", value: 0.7 },
      ]
    case "interacting":
      return [
        { id: "ParamAngleY", value: 8 },
        { id: "ParamAngleZ", value: 5 },
      ]
    case "idle":
      return []
  }
}
