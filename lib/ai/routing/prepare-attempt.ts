/**
 * The send options of a turn that moves to another candidate. The candidate's
 * account, key, endpoint, engine and limits are all resolved for it: nothing
 * the previous provider was called with travels along.
 */

import type {
  AppSettings,
  BuiltinEngine,
  Character,
  ChatSession,
  SendOptions,
} from "@cognia/agent-config-types"
import type { AgentExecutionSurface } from "@cognia/agent-config-types/agent-execution"
import { requestedRuntimeCapabilities } from "@cognia/agent-contracts/session-operations"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"

import {
  resolveAccountEnv,
  resolveAccountId,
  subscriptionAccountProviderFor,
} from "@/lib/ai/agent/execution/account-environment"
import { getAgentExecutionFlags } from "@/lib/ai/agent/execution/feature-flags"
import { resolveAgentExecutionEnvironment } from "@/lib/ai/agent/execution/host-environment"
import {
  rebindResolvedAgentExecutionHost,
  resolveAgentExecutionSpec,
  sendSpecFromResolved,
} from "@/lib/ai/agent/execution/resolve-agent-execution-spec"
import { builtinEngineOf, defaultEngineForProvider } from "@/lib/ai/agent/runtime-catalog/types"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import {
  applyParameterDefaults,
  applyProviderAttemptLimits,
  isNamedAccount,
  resolveProviderAttemptOptions,
} from "@/lib/ai/providers/provider-attempt-options"

export interface PrepareAttemptInput {
  candidate: Pick<ModelMappingEntry, "providerId" | "modelId">
  /** The options of the attempt this one replaces. */
  previous: SendOptions
  settings: AppSettings
  surface: AgentExecutionSurface
  sessionId: string
  /** Whose account choices the turn follows. */
  session?: ChatSession | null
  character?: Character | null
  /** The engine the turn may not leave. Absent, the candidate runs on its provider's own. */
  engine?: BuiltinEngine
  /** The turn's own sampling temperature, over the provider's and the alias's. */
  temperature?: number
}

/** Throws a `ProviderResolutionError` or `SubscriptionAccountResolutionError` when the candidate cannot be sent. */
export async function prepareRoutedAttempt({
  candidate: { providerId, modelId },
  previous,
  settings,
  surface,
  sessionId,
  session,
  character,
  engine: pinnedEngine,
  temperature,
}: PrepareAttemptInput): Promise<SendOptions> {
  const providerChanged = providerId !== previous.provider
  const accountId = resolveAccountId(providerId, session, character, settings)
  const attempt = await resolveProviderAttemptOptions(
    providerId,
    settings,
    accountId,
    isNamedAccount(accountId, session, character),
    modelId
  )
  const engine = previous.execution
    ? (pinnedEngine ?? defaultEngineForProvider(providerId))
    : undefined
  // Claude Code signs in to Anthropic through its environment; every other
  // attempt needs a key or an endpoint of its own.
  if (engine !== "claude-agent-sdk" && !attempt.providerCredentials) {
    throw new ProviderResolutionError({
      providerId,
      code: "missing_credential",
      nextAction: "add_api_key",
      reason: `No key or signed-in account is available for ${providerId}.`,
    })
  }
  const moved =
    providerChanged ||
    engine !== builtinEngineOf(previous.execution?.runtimeAdapter) ||
    // A gateway ticket is for the model it was issued for.
    previous.execution?.route.kind === "gateway"

  const next: SendOptions = {
    ...previous,
    provider: providerId,
    model: modelId,
    providerCredentials: attempt.providerCredentials,
    protocolAdapterSpec: attempt.protocolAdapterSpec,
    modelParams: applyParameterDefaults(
      attempt.modelParams,
      previous.aliasResolution?.parameterDefaults ?? previous.routingPlan?.parameterDefaults,
      { providerId, modelId, settings, ...(engine ? { engine } : {}) }
    ),
    providerConcurrencyLimit: attempt.concurrentLimit,
    fallbackModel: undefined,
    ...(previous.aliasResolution
      ? {
          aliasResolution: {
            ...previous.aliasResolution,
            resolvedTo: { providerId, modelId },
          },
        }
      : {}),
  }
  if (temperature !== undefined && engine !== "claude-agent-sdk") {
    next.modelParams = { ...next.modelParams, temperature }
  }
  if (moved) {
    // Another provider or engine cannot continue the previous one's own
    // conversation; the send rebuilds it from the transcript.
    next.expectedRuntimeSessionId = undefined
    next.resumeSessionId = undefined
    next.forkFromSessionId = undefined
    next.initialConversation = undefined
    if (engine === "ai-sdk") next.claudeAgentSdk = undefined
    const accountEnv = await candidateAccountEnv(
      providerId,
      accountId,
      engine === "claude-agent-sdk" || !attempt.providerCredentials
    )
    const env = {
      ...withoutProviderEnv(previous.env, previous.provider, settings),
      ...accountEnv,
    }
    next.env = Object.keys(env).length > 0 ? env : undefined
  }
  if (previous.execution) {
    next.execution = refreezeExecution(next, previous.execution, { surface, sessionId, engine })
  }
  if (providerChanged) next.compaction = compactionAwayFrom(previous)
  Object.assign(
    next,
    applyProviderAttemptLimits(next, settings, previous.modelParams?.maxOutputTokens)
  )
  return next
}

async function candidateAccountEnv(
  providerId: string,
  accountId: string | null,
  required: boolean
): Promise<Record<string, string>> {
  try {
    return await resolveAccountEnv(providerId, accountId)
  } catch (error) {
    // A provider reached with its own key runs without an account.
    if (required) throw error
    return {}
  }
}

/** What each account system puts in the environment, beside Claude Code's own variables. */
const ACCOUNT_ENV: Readonly<Record<string, readonly string[]>> = {
  codex: ["CODEX_ACCESS_TOKEN", "CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
  opencode: ["OPENCODE_API_KEY", "OPENCODE_BASE_URL"],
  commandcode: ["COMMAND_CODE_API_KEY", "COMMAND_CODE_BASE_URL"],
}

const CLAUDE_CODE_ENV =
  /^(?:CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS|CUSTOM_HEADER_.*))$/

function withoutProviderEnv(
  env: Record<string, string> | undefined,
  providerId: string | undefined,
  settings: AppSettings
): Record<string, string> {
  const account = subscriptionAccountProviderFor(
    providerId ?? "anthropic",
    settings.customProviders
  )
  const names = (account && ACCOUNT_ENV[account]) || []
  return Object.fromEntries(
    Object.entries(env ?? {}).filter(
      ([name]) => !CLAUDE_CODE_ENV.test(name) && !names.includes(name)
    )
  )
}

/** Resolve the wire spec again for the pair it now names. What the turn is composed of stays. */
function refreezeExecution(
  options: SendOptions,
  previous: NonNullable<SendOptions["execution"]>,
  context: { surface: AgentExecutionSurface; sessionId: string; engine?: BuiltinEngine }
): NonNullable<SendOptions["execution"]> {
  const { spec, missingRequired } = resolveAgentExecutionSpec({
    surface: context.surface,
    environment: resolveAgentExecutionEnvironment(),
    // No ticket is issued here, so the attempt calls its provider directly.
    flags: { ...getAgentExecutionFlags(), gatewayAgentRouteTickets: false },
    policy: {
      executionKind: previous.executionKind,
      requires: requestedRuntimeCapabilities(options),
      ...(context.engine ? { runtimePolicy: context.engine } : {}),
    },
    legacy: { providerId: options.provider, modelId: options.model },
    identity: {
      sessionId: context.sessionId,
      runId: previous.identity.runId,
      ...(previous.identity.parentRunId ? { parentRunId: previous.identity.parentRunId } : {}),
      ...(options.turnId ? { turnId: options.turnId } : {}),
    },
  })
  if (missingRequired.length > 0) {
    throw new ProviderResolutionError({
      providerId: options.provider,
      code: "capability_missing",
      reason: `${options.provider} cannot run this turn: ${missingRequired.join(", ")} is unavailable.`,
    })
  }
  return {
    ...sendSpecFromResolved(
      spec.hostRef === previous.hostRef
        ? spec
        : rebindResolvedAgentExecutionHost(spec, previous.hostRef)
    ),
    ...(previous.composition ? { composition: previous.composition } : {}),
    ...(previous.compositionUnavailable ? { compositionUnavailable: true } : {}),
  }
}

/**
 * A summary target without credentials is a model of the turn's own provider.
 * It keeps that provider's when the turn leaves, or the next one would be asked
 * for a model it does not have.
 */
function compactionAwayFrom({
  compaction,
  provider,
  providerCredentials,
  protocolAdapterSpec,
}: SendOptions): SendOptions["compaction"] {
  if (!compaction?.summary || compaction.summary.credentials) return compaction
  const { summary, ...rest } = compaction
  if (!providerCredentials) return rest
  return {
    ...rest,
    summary: {
      ...summary,
      ...(provider ? { providerId: provider } : {}),
      protocol: providerCredentials.protocol,
      credentials: providerCredentials,
      ...(protocolAdapterSpec ? { protocolAdapterSpec } : {}),
    },
  }
}
