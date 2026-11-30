/**
 * The coding template's stage table (ADR-0264 §1, plan §6 P01–P08).
 *
 * Data, not code: each stage names the plan step it implements, the person's
 * decision it may wait on and where its exits lead. `advance.ts` runs the
 * stages; this table is what the timeline, the stage marker and the tests
 * read, so a stage cannot be added to one without the other.
 */
import type { PluginDeliveryDecision } from "@cognia/plugin-sdk"

/** A delivery decision's kind, as the host names it. */
export type DecisionKind = PluginDeliveryDecision["kind"]

export type DeliveryStage =
  "readiness" | "plan" | "dispatch" | "execute" | "verify" | "publish" | "accept" | "complete"

export interface StageDef {
  id: DeliveryStage
  /** The plan step it implements. */
  step: "P02" | "P03" | "P04" | "P05" | "P06" | "P07" | "P08"
  /** The decision a person may be asked here. */
  decisions: readonly DecisionKind[]
  /** Where an approve, a rework or a person's revise sends the delivery. */
  next: DeliveryStage | null
  rework?: DeliveryStage
}

export interface DeliveryTemplate {
  id: "coding"
  /** Bumped whenever the table changes; a delivery records the revision it started on. */
  revision: number
  stages: readonly StageDef[]
}

export const CODING_TEMPLATE: DeliveryTemplate = {
  id: "coding",
  revision: 1,
  stages: [
    // P01 (intake) happens before a delivery record exists: `intake.ts`.
    { id: "readiness", step: "P02", decisions: ["clarification"], next: "plan" },
    { id: "plan", step: "P03", decisions: ["plan", "recovery"], next: "dispatch", rework: "plan" },
    { id: "dispatch", step: "P04", decisions: ["recovery"], next: "execute" },
    { id: "execute", step: "P05", decisions: ["recovery", "clarification"], next: "verify" },
    { id: "verify", step: "P06", decisions: ["recovery"], next: "publish", rework: "execute" },
    { id: "publish", step: "P07", decisions: ["acceptance", "recovery"], next: "accept" },
    { id: "accept", step: "P08", decisions: ["acceptance"], next: "complete", rework: "execute" },
    { id: "complete", step: "P08", decisions: [], next: null },
  ],
}

export function stageDef(stage: DeliveryStage): StageDef {
  const def = CODING_TEMPLATE.stages.find((entry) => entry.id === stage)
  if (!def) throw new Error(`Unknown delivery stage '${stage}'`)
  return def
}

/** Position on the stage marker: 1-based, out of the stages a person sees. */
export function stageIndex(stage: DeliveryStage): { index: number; total: number } {
  const visible = CODING_TEMPLATE.stages.filter((entry) => entry.id !== "complete")
  const at = visible.findIndex((entry) => entry.id === stage)
  return { index: at < 0 ? visible.length : at + 1, total: visible.length }
}

export function isDeliveryStage(value: unknown): value is DeliveryStage {
  return CODING_TEMPLATE.stages.some((entry) => entry.id === value)
}
