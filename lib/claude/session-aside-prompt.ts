/**
 * Lightweight side-chat prompt helper and send-options runtime metadata map.
 *
 * Extracted from `lib/claude/build-options.ts` so `hooks/chat/*` (mounted in
 * `AppRuntime` via `AgentChatRuntimeProvider`) can resolve side-chat prompts
 * and WeakMap metadata without statically pulling `build-options.ts` and all
 * 13 `@ai-sdk/*` provider packages into the root layout chunk.
 */

import type { SendOptions } from "@cognia/agent-config-types"
import { ASIDE_READ_ONLY_PROMPT, ASIDE_SYSTEM_PROMPT } from "@/lib/agent/prompts/side-chat"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { resolvePrompt } from "@/lib/prompts/resolve"
import type { PromptOverrideSnapshot } from "@/lib/prompts/snapshot"

const asideRuntimeByOptions = new WeakMap<SendOptions, AgentRuntimeRef>()

export function setResolvedSessionAsideRuntime(
  options: SendOptions,
  runtimeRef: AgentRuntimeRef
): void {
  asideRuntimeByOptions.set(options, runtimeRef)
}

export function resolvedSessionAsideRuntime(options: SendOptions): AgentRuntimeRef | undefined {
  return asideRuntimeByOptions.get(options)
}

export function sessionAsideSystemPrompt(
  readOnly: boolean,
  snapshot?: PromptOverrideSnapshot | null
): string {
  return [ASIDE_SYSTEM_PROMPT, ...(readOnly ? [ASIDE_READ_ONLY_PROMPT] : [])]
    .map((def) => resolvePrompt(def, { snapshot }).text)
    .join("\n\n")
}
