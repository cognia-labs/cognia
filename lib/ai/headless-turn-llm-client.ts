/**
 * `LlmClient` backed by ONE headless Claude turn, for renderer features that
 * must keep working without a renderer-visible API key.
 *
 * The sibling factory (`lib/ai/renderer-llm-client.ts`) calls the provider
 * DIRECTLY from the renderer with the AI SDK, so it needs
 * `AppSettings.providerSettings[provider].apiKey` and returns `null` without
 * one. That is correct for silent background chores — but it also means every
 * feature built on it is dead for the app's primary auth mode: a Claude
 * subscription keeps its OAuth bearer in the keyring / sidecar (ADR-0025) and
 * never exposes it to the renderer. A user-invoked action that answers "not
 * configured" on a perfectly configured install reads as a broken feature.
 *
 * This client closes that gap over the transport the chat itself uses:
 * `runAndCaptureAssistantReply` runs one turn against a memory-only session id
 * that is never persisted (same pattern as `lib/a2ui/ai-generate.ts`), so the
 * subscription bearer is used where it lives — in the host — and nothing lands
 * in the user's history.
 *
 * Scope, deliberately: this is for EXPLICIT, user-invoked one-shots (the
 * composer's prompt-enhance wand). Per-keystroke helpers — ghost text,
 * starter / follow-up suggestions — must NOT fall back here: a full agent turn
 * per burst is the wrong cost shape, and their silent `null` is a correct
 * degradation. Try the direct client first and use this only as a fallback,
 * so a configured BYOK key still gets the cheap fast model.
 */

import type { ChatSession, SendOptions, UtilityModelConfig } from "@cognia/agent-config-types"
import type { LlmClient, LlmClientCallOptions } from "@/lib/twin/distill/llm"
import { capturedTurnUnfinished } from "@/lib/ai/agent/execution/capture-types"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { resolveEffectiveBuiltInModelSelection } from "@/lib/ai/app-default-model"
import { BackgroundModelUnavailableError } from "@/lib/ai/background-model"
import { resolveDerivedDefault } from "@/lib/ai/model-options"
import { providerAvailabilityContext } from "@/lib/ai/provider-availability"
import { resolveRoleTierModel } from "@/lib/ai/routing/auto-model-resolution"
import { mayCogniaPickProvider } from "@/lib/ai/routing/data-policy"
import { getExecutionBroker } from "@/lib/execution/broker"
import { isTauri } from "@/lib/tauri"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { useSettingsStore } from "@/stores/settings"

export interface BuildHeadlessTurnClientArgs {
  /**
   * The session whose model / provider the turn should inherit. Only those two
   * fields are read — the turn runs under a fresh, unpersisted id, so the
   * user's conversation is never touched.
   */
  session: ChatSession | null | undefined
  /**
   * Optional per-feature provider/model override (e.g. `composerAssistance.model`).
   * Applied over `session` so falling back to a headless turn preserves an
   * explicitly configured utility model instead of silently reverting to the
   * app default.
   */
  override?: UtilityModelConfig
  /** Broker lease label, i.e. what this shows up as in the runs console. */
  label: string
  /**
   * A conversation whose running turn waits for the answers, which may then use
   * its place in a full provider lane.
   */
  waitingSessionId?: string
}

/**
 * Is a live model turn reachable from this renderer at all? Pure web with no
 * paired companion has no transport, so there is nothing to fall back TO.
 */
export function canRunHeadlessTurn(): boolean {
  return isTauri() || hasWebCompanionTarget()
}

/**
 * The clamp that makes a turn answer in text only: no tools, no MCP, no
 * compaction, nobody to ask. An agent that can reach for Read or Bash here
 * would work on the request instead of answering it.
 */
export const TEXT_ONLY_TURN = {
  permissionMode: "dontAsk",
  compaction: { enabled: false },
  toolSurface: "none",
  allowedTools: [],
  mcpServers: {},
  maxTurns: 1,
} satisfies Partial<SendOptions>

function mintTurnId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Turn a running total into deltas.
 *
 * The capture reports the reply's accumulated text, not what changed, and an
 * `LlmClient.stream` yields deltas — so each report yields only the part past
 * what was already yielded. A report that is not an extension of it (a chat
 * middleware rewrote the text mid-stream) cannot be expressed as a delta and is
 * skipped; the settled reply is reconciled the same way at the end.
 */
export async function* deltasFromRunningTotal(
  start: (onTotal: (text: string) => void) => Promise<string>
): AsyncGenerator<string> {
  let yielded = ""
  let pending = ""
  let settled = false
  let failure: { error: unknown } | null = null
  let finalText = ""
  let wake: (() => void) | null = null
  const notify = () => {
    const resume = wake
    wake = null
    resume?.()
  }

  const onTotal = (text: string) => {
    const seen = yielded + pending
    if (text.length <= seen.length || !text.startsWith(seen)) return
    pending += text.slice(seen.length)
    notify()
  }
  const run = start(onTotal).then(
    (text) => {
      finalText = text
    },
    (error: unknown) => {
      failure = { error }
    }
  )
  void run.finally(() => {
    settled = true
    notify()
  })

  while (true) {
    if (pending) {
      const next = pending
      pending = ""
      yielded += next
      yield next
      continue
    }
    if (settled) break
    await new Promise<void>((resolve) => {
      wake = resolve
    })
  }
  await run
  if (failure) throw (failure as { error: unknown }).error
  if (finalText.length > yielded.length && finalText.startsWith(yielded)) {
    yield finalText.slice(yielded.length)
  }
}

interface TurnTarget {
  provider: string | undefined
  model: string | undefined
  /** The turn keeps the session's agent and account. */
  ofSession: boolean
}

/**
 * What the turn starts from, or `null` when the data policy leaves nothing. The
 * policy binds the session's and the app's provider here, because neither was
 * named for this feature.
 */
function turnTarget(
  session: ChatSession | null | undefined,
  override: UtilityModelConfig | undefined
): TurnTarget | null {
  const provider = override?.providerOverride?.trim() || undefined
  const model = override?.model?.trim() || undefined
  if (provider) {
    // Do not pair an overridden provider with a session model from a different provider (#24).
    const ofSession = provider === session?.providerOverride
    return { provider, model: model ?? (ofSession ? session?.model : undefined), ofSession }
  }
  const settings = useSettingsStore.getState().settings
  const inherited = {
    provider: session?.providerOverride,
    model: model ?? session?.model,
    ofSession: true,
  }
  if (!settings) return inherited
  const selection = resolveEffectiveBuiltInModelSelection({
    session: { model: inherited.model, providerOverride: inherited.provider },
    appSettings: settings,
    ...resolveDerivedDefault(providerAvailabilityContext(settings)),
  })
  const agentLane = isExternalAgentProviderId(session?.providerOverride)
  // Auto applies the policy itself when it routes the turn.
  if (
    (selection.autoRequested && !agentLane) ||
    mayCogniaPickProvider(agentLane ? session!.providerOverride! : selection.provider, settings)
  ) {
    return inherited
  }
  const allowed = resolveRoleTierModel({ role: "utility", appSettings: settings })
  return allowed ? { provider: allowed.providerId, model: allowed.modelId, ofSession: false } : null
}

/**
 * Build the fallback client, or `null` when no transport can carry a turn or the
 * data policy leaves no provider for it.
 *
 * `getUsageSnapshot` is intentionally not implemented: usage is already
 * attributed to the turn by the normal execution path. `stream` rides the
 * capture's running-total callback, so a caller that shows the reply as it
 * grows (the transcript selection capsule) does not sit on a spinner for the
 * whole turn on a subscription install.
 */
export function buildHeadlessTurnLlmClient({
  session,
  override,
  label,
  waitingSessionId,
}: BuildHeadlessTurnClientArgs): LlmClient | null {
  if (!canRunHeadlessTurn()) return null
  const target = turnTarget(session, override)
  if (!target) return null

  const { ofSession } = target
  let resolvedProvider = target.provider
  let resolvedModel = target.model

  const answer = async (
    prompt: string,
    options: LlmClientCallOptions | undefined,
    onPartial?: (accumulatedText: string) => void
  ): Promise<string> => {
    const turnSessionId = mintTurnId()
    const [{ resolveSendOptions }, { runAndCaptureAssistantReply }] = await Promise.all([
      import("@/lib/claude/build-options"),
      import("@/lib/ai/agent/execution/run-and-capture"),
    ])
    const appSettings = useSettingsStore.getState().settings
    // The full resolver, then a clamp — same order as every other
    // programmatic turn in the app. It is what picks the provider, the
    // runtime and the credentials; skipping it would mean re-deriving that
    // chain here and drifting from it.
    const {
      // A rewrite is not the assistant answering: `system` fully REPLACES the
      // SDK prompt, and the two fields are mutually exclusive, so the
      // resolver's append has to come off with it.
      appendSystemPrompt: _appendedByResolver,
      ...base
    } = await resolveSendOptions({
      session: {
        id: turnSessionId,
        ...(target.model ? { model: target.model } : {}),
        ...(target.provider ? { providerOverride: target.provider } : {}),
        ...(ofSession && session?.accountId ? { accountId: session.accountId } : {}),
        ...(ofSession && session?.characterId ? { characterId: session.characterId } : {}),
      } as unknown as ChatSession,
      appSettings,
    })

    // Only the resolver knows the provider the session's agent brings.
    if (
      base.provider &&
      !override?.providerOverride?.trim() &&
      !mayCogniaPickProvider(base.provider, appSettings)
    ) {
      throw new BackgroundModelUnavailableError({
        kind: "refused",
        reason: "data-policy",
        providerId: base.provider,
        message: `The data policy does not allow provider "${base.provider}" for background work.`,
      })
    }
    if (base.provider) resolvedProvider = base.provider
    if (base.model) resolvedModel = base.model

    const modelParams =
      options?.maxTokens !== undefined ||
      options?.temperature !== undefined ||
      options?.stopSequences !== undefined ||
      options?.maxRetries !== undefined ||
      base.modelParams
        ? {
            ...base.modelParams,
            ...(options?.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
            ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
            ...(options?.stopSequences !== undefined
              ? { stopSequences: options.stopSequences }
              : {}),
            ...(options?.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
          }
        : undefined

    const result = await runAndCaptureAssistantReply(
      turnSessionId,
      prompt,
      {
        ...base,
        ...(options?.system ? { systemPrompt: options.system } : {}),
        ...(modelParams ? { modelParams } : {}),
        ...TEXT_ONLY_TURN,
      },
      {
        execution: {
          kind: "subagent",
          label,
          ...(waitingSessionId ? { calledFrom: waitingSessionId } : {}),
        },
        ...(options?.abortSignal ? { signal: options.abortSignal } : {}),
        ...(onPartial ? { onPartial } : {}),
      }
    )
    if (result.usage) {
      options?.onUsage?.({
        inputTokens: result.usage.inputTokens ?? 0,
        outputTokens: result.usage.outputTokens ?? 0,
        cacheReadTokens: result.usage.cacheReadInputTokens ?? 0,
        cacheCreationTokens: result.usage.cacheCreationInputTokens ?? 0,
      })
    }
    const unfinished = capturedTurnUnfinished(result)
    if (unfinished) {
      throw new Error(`Headless turn failed (${unfinished})`)
    }
    return result.text
  }

  const runTurn: typeof answer = (...args) =>
    waitingSessionId
      ? getExecutionBroker().waitFor(waitingSessionId, () => answer(...args))
      : answer(...args)

  return {
    get provider() {
      return resolvedProvider
    },
    get model() {
      return resolvedModel
    },
    complete: (prompt, options) => runTurn(prompt, options),
    stream: (prompt, options) =>
      deltasFromRunningTotal((onTotal) => runTurn(prompt, options, onTotal)),
  }
}
