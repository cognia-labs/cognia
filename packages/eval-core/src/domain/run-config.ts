/**
 * Eval run configuration — the target matrix × scorer subset × repetitions ×
 * case subset that `lib/ai/eval/run-config.ts:runConfiguredEval` expands into
 * one pinned {@link import("./eval").EvalReport} per target variant.
 */

export type TargetKind = "chat" | "team" | "workflow" | "twin" | "prompt-slot"

export interface ChatTargetSpec {
  kind: "chat"
  label: string
  providerId?: string
  model: string
  characterId?: string
  cwd?: string
  timeoutMs?: number
}

export interface TeamTargetSpec {
  kind: "team"
  label: string
  teamId: string
  timeoutMs?: number
  /** Total monetary ceiling shared by all billable calls in this isolated run. */
  maxCostUsd?: number
  price?: { inputPerMillion: number; outputPerMillion: number; currency: string }
}

export interface WorkflowTargetSpec {
  kind: "workflow"
  label: string
  workflowId: string
  /** Immutable workflow version used by deployment-quality evidence. */
  versionId?: string
  timeoutMs?: number
}

export interface TwinTargetSpec {
  kind: "twin"
  label: string
  twinId: string
  providerId?: string
  model: string
  timeoutMs?: number
}

/** Which of a Prompt Center slot's versions a frozen template is. */
export type PromptSlotVersion = "shipped" | "published" | "draft"

/** A declared template variable, frozen with the template it belongs to. */
export interface PromptSlotVariable {
  name: string
  required: boolean
  maxChars: number
}

/**
 * One version of a Prompt Center slot, frozen for a side-by-side comparison
 * over a dataset version (ADR-0236). Each case renders `template` with its
 * `inputVars` into the system prompt of one direct model call, so the
 * versions differ in the slot text alone. A case missing a required variable
 * fails before any model call.
 */
export interface PromptSlotTargetSpec {
  kind: "prompt-slot"
  label: string
  /** The slot's prompt definition id. */
  promptId: string
  /** The versions whose text is `template`; one entry unless several match. */
  versions: PromptSlotVersion[]
  template: string
  /** Digest of `template`: what links a publish of that text to this run. */
  templateDigest: string
  variables: PromptSlotVariable[]
  providerId: string
  model: string
  timeoutMs?: number
}

export type TargetSpec =
  ChatTargetSpec | TeamTargetSpec | WorkflowTargetSpec | TwinTargetSpec | PromptSlotTargetSpec

/** Case-subset selector applied before a run. All fields are AND-combined. */
export interface CaseSubset {
  split?: string
  capabilities?: string[]
  failureModes?: string[]
  caseIds?: string[]
}

export interface EvalRunConfig {
  targets: TargetSpec[]
  /** Explicitly collect target responses without running scorers. */
  collectOnly?: boolean
  /** Scorer ids to apply; empty = all available when scoring. */
  scorerIds: string[]
  k: number
  subset?: CaseSubset
}

/** Compact echo of the variant stored on a produced report. */
export interface EvalRunConfigSummary {
  targetKind: TargetKind
  targetId?: string
  targetVersionId?: string
  /** The model a chat, twin or prompt target ran on, and the provider it was picked under. */
  targetModel?: string
  targetProvider?: string
  judgeModel?: string
  judgeProvider?: string
  collectOnly?: boolean
  scorerIds: string[]
  k: number
  subset?: CaseSubset
}
