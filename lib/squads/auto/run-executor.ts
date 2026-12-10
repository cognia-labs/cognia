/**
 * Non-team executor bindings for the orchestration dispatcher.
 *
 * When `chooseExecutor` picks `single-send` or `panel`, the proposal isn't a
 * team — there's no roster/DAG to materialize. These helpers bind the
 * (PII-redacted) `proposal.objective` to one routed prompt or to a Router +
 * Fusion Panel (ADR-0268 R5) and return a chat-facing markdown report. This is
 * the single place those executors are wired to a proposal, shared by the GUI
 * dialog and the CLI controller.
 *
 * All model access is injected, so callers (and tests) supply their own
 * routed-prompt runner, alias source and Panel runner.
 */

import { askPanel, panelReportMarkdown } from "@/lib/router-fusion/gate/panel-run"
import type { RouterFusionGateSettings } from "@/lib/router-fusion/gate/feature-gate"
import type { RoutedPromptLedger } from "@/lib/workflow/nodes/ai/ai-prompt-routed"
import type { LlmClient } from "@/lib/twin/distill/llm"
import type { AutoOrchestrationProposal } from "./types"

/** One routed prompt on a model alias. */
export type RoutedPromptRunner = (input: {
  modelAlias: string
  userPrompt: string
  signal?: AbortSignal
}) => Promise<{ completion: string }>

export interface RunExecutorDeps {
  /** Enabled routing aliases; single-send answers on the first. */
  loadAliases: () => Promise<string[]>
  /** Routed prompt runner for single-send. */
  runPrompt: RoutedPromptRunner
  /** Direct renderer LLM client fallback for single-send when no routing aliases exist. */
  client?: LlmClient | null
}

/** Common result shape: a chat-facing report + whether it actually ran. */
export interface ExecutorRunResult {
  markdown: string
  ok: boolean
}

/**
 * A routed prompt booked as Agent work (ADR-0188 D27): every attempt, the
 * fallbacks included, is its own reservation on the ledger's surface.
 */
export async function routedAgentPrompt(ledger: RoutedPromptLedger): Promise<RoutedPromptRunner> {
  const { runRoutedPrompt, defaultRoutedPromptDeps } =
    await import("@/lib/workflow/nodes/ai/ai-prompt-routed")
  const routedDeps = await defaultRoutedPromptDeps({ routingSurface: "agent", ledger })
  return async (input) => {
    const out = await runRoutedPrompt(
      {
        modelAlias: input.modelAlias,
        userPrompt: input.userPrompt,
        ...(input.signal ? { signal: input.signal } : {}),
        log: () => {},
      },
      routedDeps
    )
    return { completion: out.completion }
  }
}

/**
 * Execute a `single-send` proposal directly as one single-agent turn without
 * materializing a Squad or composing a roster/DAG. Uses the first configured
 * routing alias when available, falling back to the active renderer LLM client.
 */
export async function runSingleSendFromProposal(
  proposal: AutoOrchestrationProposal,
  deps: RunExecutorDeps
): Promise<ExecutorRunResult> {
  const aliases = await deps.loadAliases()
  if (aliases.length > 0) {
    const out = await deps.runPrompt({
      modelAlias: aliases[0],
      userPrompt: proposal.objective,
    })
    return { markdown: out.completion, ok: true }
  }
  if (deps.client) {
    const completion = await deps.client.complete(proposal.objective)
    return { markdown: completion, ok: true }
  }
  return {
    markdown:
      "No active model available for single-agent execution. Configure a provider or routing alias in Settings.",
    ok: false,
  }
}

export interface PanelExecutorDeps {
  /** The account settings the gate reads and the run is routed against. */
  settings: RouterFusionGateSettings | null | undefined
  /** The workspace the objective belongs to: its data class applies. */
  workspaceId?: string | null
  /** The conversation or run the proposal came from, so a nested Panel is refused. */
  scopeId?: string | null
  featureId: string
  signal?: AbortSignal
  /** The Panel runner; injected in tests. */
  ask?: typeof askPanel
}

/**
 * Ask a Panel about the proposal's objective: two models answer, a judge
 * compares them and one answer is written. Router + Fusion off, or a refusal,
 * comes back as a report that says why, with `ok: false`.
 */
export async function runPanelFromProposal(
  proposal: AutoOrchestrationProposal,
  deps: PanelExecutorDeps
): Promise<ExecutorRunResult> {
  const outcome = await (deps.ask ?? askPanel)({
    question: proposal.objective,
    origin: "agent",
    featureId: deps.featureId,
    settings: deps.settings,
    workspaceId: deps.workspaceId ?? null,
    scopeId: deps.scopeId ?? null,
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  return { markdown: panelReportMarkdown(outcome), ok: outcome.kind === "answered" }
}
