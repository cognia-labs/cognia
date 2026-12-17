/**
 * Outbound send safety checks: content-safety guards, retained-session admission, and PII checks.
 */

import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  assertSafeModelInput,
  assertSafeModelHistory,
  assertSafeToolDefinitions,
  ContentSafetyBlockedError,
} from "@cognia/content-safety"
import type { SendOptions } from "../../shared/wire/inbound.ts"
import type { HostSession } from "../sessions/types.ts"
import { restartReason } from "../sessions/lifecycle.ts"

/** Backstop for headless and restored sends that never pass renderer preparation. */
export function assertProviderVisibleContentSafety({
  prompt,
  options,
}: {
  prompt?: unknown
  options?: SendOptions
}): void {
  if (options?.contentSafety?.injectionProtection !== true) return
  if (
    options.execution?.runtimeAdapter === "claude-agent-sdk" &&
    (options.resumeSessionId || options.forkFromSessionId)
  )
    throw new ContentSafetyBlockedError(["unverified_native_resume"])
  assertSafeModelInput(prompt)
  if (options.initialConversation) assertSafeModelHistory(options.initialConversation)
  if (options.pluginTools) assertSafeToolDefinitions(options.pluginTools)
}

/** A retained-context probe is only a hint until admission checks its identity. */
export function retainedRuntimeSendIsSafe(
  existing: HostSession | undefined,
  options?: SendOptions
) {
  if (
    existing &&
    !Array.isArray(options?.initialConversation) &&
    options?.personalVisibilityHasWithheld === true &&
    options?.personalVisibilityDigest !== existing.sendOptions?.personalVisibilityDigest
  )
    return false
  if (
    existing?.multiTurn === true &&
    existing.sendOptions?.execution?.runtimeAdapter === "ai-sdk" &&
    !Array.isArray(options?.initialConversation) &&
    (restartReason(existing, options) === "runtime feature policy changed" ||
      restartReason(existing, options) === "runtime surface changed")
  )
    return false
  if (typeof options?.expectedRuntimeSessionId !== "string") return true
  return (
    !!existing &&
    existing.sdkSessionId === options.expectedRuntimeSessionId &&
    existing.q?.closed !== true &&
    restartReason(existing, options) === null
  )
}

/** Return true when all provider-visible fields in a send payload pass PII redaction checks. */
export function providerVisibleSendPayloadIsSafe({
  prompt,
  options,
}: {
  prompt?: unknown
  options?: SendOptions
}) {
  const sdk = options?.claudeAgentSdk
  return hasNoLeakingPiiDeep({
    prompt,
    ...(options?.initialConversation ? { initialConversation: options.initialConversation } : {}),
    systemPrompt: options?.systemPrompt,
    dynamicSystemPrompt: options?.dynamicSystemPrompt,
    dynamicTurnContext: options?.dynamicTurnContext,
    appendSystemPrompt: options?.appendSystemPrompt,
    ...(options?.agents ? { agents: options.agents } : {}),
    ...(options?.pluginTools ? { pluginTools: options.pluginTools } : {}),
    ...(options?.toolPermissionRules ? { toolPermissionRules: options.toolPermissionRules } : {}),
    ...(options?.runtimeExtensions ? { runtimeExtensions: options.runtimeExtensions } : {}),
    ...(sdk
      ? {
          claudeAgentSdk: {
            systemPrompt: sdk.systemPrompt,
            outputFormat: sdk.outputFormat,
            permissionPromptToolName: sdk.permissionPromptToolName,
            planModeInstructions: sdk.planModeInstructions,
            skills: sdk.skills,
            toolAliases: sdk.toolAliases,
            toolConfig: sdk.toolConfig,
            tools: sdk.tools,
          },
        }
      : {}),
  })
}
