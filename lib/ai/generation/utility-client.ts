/**
 * Renderer-side "background utility model" client factory.
 *
 * Cheap, non-chat helper tasks — conversation-title generation
 * (`lib/ai/generation/title.ts`) and timeline label summaries
 * (`lib/ai/generation/turn-label.ts`) — need a real `LlmClient` resolvable in
 * the renderer process, exactly like the `/goal` judge
 * (`lib/goal/judge-client.ts`). Both share `buildRendererLlmClient`
 * (`lib/ai/renderer-llm-client.ts`); this wrapper maps the
 * {@link UtilityModelConfig} override shape onto it and asks for the utility
 * role, which runs on the provider's cheapest current model.
 */

import type {
  AgentModelRole,
  AppSettings,
  Character,
  ChatSession,
  UtilityModelConfig,
} from "@cognia/agent-config-types"
import type { LlmClient } from "@/lib/twin/distill/llm"
import type { BackgroundModelRefusal } from "@/lib/ai/background-model"
import {
  backgroundCallRefusal,
  buildRendererLlmClient,
  type BuildRendererLlmClientArgs,
} from "@/lib/ai/renderer-llm-client"

export interface BuildUtilityClientArgs {
  session: ChatSession | null | undefined
  appSettings: AppSettings | null | undefined
  /** Per-feature provider/model override (e.g. `appSettings.conversationTitle`). */
  override?: UtilityModelConfig
  /** Telemetry-only feature id forwarded to the resolver. */
  featureId: string
  /** The conversation's agent, when the caller has it. */
  agent?: Character | null
  /** Defaults to `utility`. */
  role?: AgentModelRole
  /** The call is a step of the conversation's own turn. */
  ownTurn?: boolean
  /** Router + Fusion surface (ADR-0188); background chores are `utilityLedger`. */
  ledgerSurface?: BuildRendererLlmClientArgs["ledgerSurface"]
  /** Where the run came from, for the run list. */
  ledgerOrigin?: BuildRendererLlmClientArgs["ledgerOrigin"]
  /** Workspace the call belongs to; defaults to the session's own. */
  workspaceId?: string | null
}

function rendererArgs({
  override,
  role = "utility",
  ...args
}: BuildUtilityClientArgs): BuildRendererLlmClientArgs {
  return {
    ...args,
    role,
    providerOverride: override?.providerOverride,
    modelOverride: override?.model,
  }
}

/**
 * Build the `LlmClient` a background helper uses, on the model
 * `pickBackgroundModel` answers with (`lib/ai/background-model.ts`). Returns
 * `null` (not an error) when no provider can or may serve the call.
 */
export function buildUtilityLlmClient(args: BuildUtilityClientArgs): LlmClient | null {
  return buildRendererLlmClient(rendererArgs(args))
}

/** Why {@link buildUtilityLlmClient} returns `null` for these arguments. */
export function utilityCallRefusal(args: BuildUtilityClientArgs): BackgroundModelRefusal | null {
  return backgroundCallRefusal(rendererArgs(args))
}
