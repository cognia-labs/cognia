import type { SendOptions } from "@cognia/agent-config-types"

import { claudeCodeServesNatively } from "@/lib/ai/agent/runtime-catalog/types"

/**
 * Whose cost figure a turn's result carries.
 *
 * - `true`: the Claude Agent SDK priced its own provider's turn, so even a zero
 *   is the price.
 * - `false`: the SDK priced a model of another provider as if it were
 *   Anthropic's. The figure means nothing; the price table decides.
 * - `undefined`: the AI SDK rail passes on what the provider reported and writes
 *   zero when it reported nothing.
 */
export function turnCostAuthority(
  options: Pick<SendOptions, "execution" | "provider"> | undefined
): boolean | undefined {
  return options?.execution?.runtimeAdapter === "claude-agent-sdk"
    ? claudeCodeServesNatively(options.provider)
    : undefined
}
