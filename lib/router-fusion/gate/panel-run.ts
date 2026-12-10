/**
 * Ask a Panel by name (ADR-0188 B3, ADR-0268 R5): two independent models
 * answer, a judge compares them and one answer is written from what survived.
 *
 * `/council` (desktop and TUI), `/orchestrate` and the Squad auto-compose
 * dialog ask through here. They used to fan a prompt out on their own
 * (Council's councillors and synthesizer, Ensemble's samples); Panel is the
 * one multi-model answer now, so they share its role aliases, its ledger and
 * its run records instead.
 *
 * A Panel asked for by name is explicit work: it needs Router + Fusion on, not
 * the Agents ledger switch (`routerFusionExplicitGate`). With Router + Fusion
 * off nothing loads and the caller is told so; it is never answered by a
 * single model instead (D38).
 */

import {
  runExplicitAgentFusionTurn,
  type AgentFusionAnswer,
  type ExplicitFusionTurnInput,
} from "./explicit-run"

export interface PanelQuestion {
  /** What the members answer. */
  question: string
  /** Steering every member reads first, sent as a system message. */
  instructions?: string
  origin: ExplicitFusionTurnInput["origin"]
  /** Stable id of the caller, e.g. `slash-council` or `squad-auto-compose`. */
  featureId: string
  /** The account settings: the gate reads them and the run is routed against them. */
  settings: ExplicitFusionTurnInput["settings"]
  /** The workspace the question belongs to: its data class applies. */
  workspaceId?: string | null
  /** The conversation or run this belongs to, so a nested Panel is refused (INV-09). */
  scopeId?: string | null
  signal?: AbortSignal
  /** Test seam. */
  loadHost?: ExplicitFusionTurnInput["loadHost"]
}

export type PanelOutcome =
  | AgentFusionAnswer
  | { kind: "refused"; code: string; reasons: string[]; runId?: string }
  /** Router + Fusion is off: nothing ran. */
  | { kind: "off" }

/** Run one Panel. Throws `RouterFusionUnavailableError` on a fault or a paused surface. */
export async function askPanel(input: PanelQuestion): Promise<PanelOutcome> {
  const instructions = input.instructions?.trim()
  const outcome = await runExplicitAgentFusionTurn({
    mode: "panel",
    origin: input.origin,
    featureId: input.featureId,
    messages: [
      ...(instructions ? [{ role: "system" as const, content: instructions }] : []),
      { role: "user" as const, content: input.question.trim() || "(no text)" },
    ],
    workspaceId: input.workspaceId ?? null,
    scopeId: input.scopeId ?? null,
    settings: input.settings,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.loadHost ? { loadHost: input.loadHost } : {}),
  })
  return outcome.kind === "skipped" ? { kind: "off" } : outcome
}

/** What a Panel needs to run, for a caller that has nothing to ask yet. */
export const PANEL_SETUP_HINT =
  "A Panel seats its members from the fast and balanced model aliases and its judge from powerful (Settings → AI connections → Routing → Router + Fusion)."

const OFF_MESSAGE =
  "Router + Fusion is off, so no Panel ran. Turn it on in Settings → AI connections → Routing."

function usd(microusd: number): string {
  return `$${(microusd / 1_000_000).toFixed(4)}`
}

/**
 * The outcome as Markdown for a transcript, the TUI pager or a report: the
 * answer and one line on how it was reached, or why nothing was answered.
 */
export function panelReportMarkdown(outcome: PanelOutcome): string {
  if (outcome.kind === "off") return OFF_MESSAGE
  if (outcome.kind === "refused") {
    const reasons = outcome.reasons.length > 0 ? `: ${outcome.reasons.join(", ")}` : "."
    return `The Panel did not answer (${outcome.code})${reasons}\n\n${PANEL_SETUP_HINT}`
  }
  const quality =
    outcome.qualityStatus === "accepted"
      ? "verified"
      : outcome.qualityStatus === "degraded"
        ? "degraded: one member's answer survived"
        : "unverified"
  const calls = `${outcome.modelCalls} model call${outcome.modelCalls === 1 ? "" : "s"}`
  const warnings = outcome.warnings.length > 0 ? ` · ${outcome.warnings.join("; ")}` : ""
  return `${outcome.text}\n\n---\n*Panel · ${quality} · ${calls} · ${usd(outcome.spentMicrousd)}${warnings}*`
}
