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

import type { ChatSession, UtilityModelConfig } from "@cognia/agent-config-types"
import type { LlmClient, LlmClientCallOptions } from "@/lib/twin/distill/llm"
import { capturedTurnUnfinished } from "@/lib/ai/agent/execution/capture-types"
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
}

/**
 * Is a live model turn reachable from this renderer at all? Pure web with no
 * paired companion has no transport, so there is nothing to fall back TO.
 */
export function canRunHeadlessTurn(): boolean {
  return isTauri() || hasWebCompanionTarget()
}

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

/**
 * Build the fallback client, or `null` when no transport can carry a turn.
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
}: BuildHeadlessTurnClientArgs): LlmClient | null {
  if (!canRunHeadlessTurn()) return null

  const overrideProvider = override?.providerOverride?.trim() || undefined
  const overrideModel = override?.model?.trim() || undefined
  const sameProviderAsSession = !overrideProvider || overrideProvider === session?.providerOverride
  const initialProvider = overrideProvider || session?.providerOverride
  // Do not pair an overridden provider with a session model from a different provider (#24).
  const initialModel = overrideModel || (sameProviderAsSession ? session?.model : undefined)
  const keepSessionAccount = Boolean(session?.accountId) && sameProviderAsSession

  let resolvedProvider = initialProvider
  let resolvedModel = initialModel

  const runTurn = async (
    prompt: string,
    options: LlmClientCallOptions | undefined,
    onPartial?: (accumulatedText: string) => void
  ): Promise<string> => {
    const turnSessionId = mintTurnId()
    const [{ resolveSendOptions }, { runAndCaptureAssistantReply }] = await Promise.all([
      import("@/lib/claude/build-options"),
      import("@/lib/ai/agent/execution/run-and-capture"),
    ])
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
        ...(initialModel ? { model: initialModel } : {}),
        ...(initialProvider ? { providerOverride: initialProvider } : {}),
        ...(keepSessionAccount && session?.accountId ? { accountId: session.accountId } : {}),
        ...(sameProviderAsSession && session?.characterId
          ? { characterId: session.characterId }
          : {}),
      } as unknown as ChatSession,
      appSettings: useSettingsStore.getState().settings,
    })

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
        // One shot, no tools, no MCP, no compaction, non-interactive permissions:
        // the caller wants text back, and an agent that can reach for Read/Bash
        // here would be answering the draft instead of rewriting it.
        permissionMode: "dontAsk",
        compaction: { enabled: false },
        toolSurface: "none",
        allowedTools: [],
        mcpServers: {},
        maxTurns: 1,
      },
      {
        execution: { kind: "subagent", label },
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
