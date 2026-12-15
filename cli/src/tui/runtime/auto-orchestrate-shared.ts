/**
 * Shared auto-orchestration planning pipeline for `/orchestrate` and `/team auto`.
 * Resolves the CLI-local Dexie store, session settings, and renderer-side LLM
 * client booked to `agentsWorkflows` (ADR-0188 D27), runs `planAutoOrchestration`,
 * and formats missing-client / PII-refusal / planning-error notices consistently.
 */
import {
  planAutoOrchestration,
  AutoOrchestrationPiiError,
} from "@/lib/squads/auto/auto-orchestrate"
import type { PanelSignal } from "@/lib/squads/auto/dispatch-executor"
import type { AutoOrchestrationProposal } from "@/lib/squads/auto/types"
import { buildRendererLlmClient } from "@/lib/ai/renderer-llm-client"
import { getSession } from "@/lib/db/sessions"
import type { LlmClient } from "@/lib/twin/distill/llm"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

import type { ResolvedConfig } from "../../config/schema"
import type { TuiAction } from "../state/types"
import { resolveAppSettings } from "./goal-controller"
import { ensureDbOf, errorMessage } from "./shared"

export interface AutoOrchestrateBaseDeps {
  dispatch: (action: TuiAction) => void
  config: ResolvedConfig
  sessionId: string
  signal?: AbortSignal
  // ── injectable seams (default to the real impls; faked in tests) ──
  ensureDb?: () => Promise<unknown>
  resolveSettings?: (sessionId: string, config: ResolvedConfig) => AppSettings | null
  getSession?: (id: string) => Promise<ChatSession | null | undefined>
  buildClient?: (
    session: ChatSession | null | undefined,
    appSettings: AppSettings | null
  ) => LlmClient | null
  plan?: typeof planAutoOrchestration
}

export interface ResolvedAutoOrchestrationClient {
  client: LlmClient | null
  appSettings: AppSettings | null
}

/**
 * Open the CLI-local store, resolve settings + session, and construct the
 * renderer-side LLM client used by auto-orchestration planning.
 */
export async function resolveAutoOrchestrationClient(
  deps: AutoOrchestrateBaseDeps
): Promise<ResolvedAutoOrchestrationClient> {
  await ensureDbOf(deps)()
  const appSettings = (deps.resolveSettings ?? resolveAppSettings)(deps.sessionId, deps.config)
  const session = await (deps.getSession ?? getSession)(deps.sessionId)
  const client = (
    deps.buildClient ??
    ((s, a) =>
      buildRendererLlmClient({
        session: s,
        appSettings: a,
        featureId: "agent-team-auto",
        // Composing a team is Agent work: agentsWorkflows (ADR-0188 D27), in
        // the conversation's workspace, as in the desktop dialog.
        ledgerSurface: "agentsWorkflows",
        ledgerOrigin: "agent",
      }))
  )(session, appSettings)
  return { client, appSettings }
}

export interface RunAutoOrchestrationPlanInput {
  objective: string
  /** User-facing command label used in error notices (e.g. `"Orchestrate"` or `"Auto-compose"`). */
  label: string
  panelSignal?: PanelSignal
}

export interface RunAutoOrchestrationPlanResult {
  proposal: AutoOrchestrationProposal
  client: LlmClient
  appSettings: AppSettings | null
}

/**
 * Resolve the planning client and execute `planAutoOrchestration`. Dispatches a
 * user-facing notice and returns `null` when no renderer-side API key is
 * available, when the PII gate refuses the objective, or when planning throws.
 */
export async function runAutoOrchestrationPlan(
  deps: AutoOrchestrateBaseDeps,
  input: RunAutoOrchestrationPlanInput
): Promise<RunAutoOrchestrationPlanResult | null> {
  const { client, appSettings } = await resolveAutoOrchestrationClient(deps)
  if (!client) {
    deps.dispatch({
      type: "NOTICE",
      message: `${input.label} needs a provider with a renderer-side API key — configure one in settings.`,
    })
    return null
  }
  try {
    const proposal = await (deps.plan ?? planAutoOrchestration)({
      objective: input.objective,
      client,
      ...(input.panelSignal ? { panelSignal: input.panelSignal } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
    return { proposal, client, appSettings }
  } catch (err) {
    const message =
      err instanceof AutoOrchestrationPiiError
        ? `${input.label} refused: the objective still contains sensitive data after redaction.`
        : `${input.label} failed: ${errorMessage(err)}`
    deps.dispatch({ type: "NOTICE", message })
    return null
  }
}
