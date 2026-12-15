import { hasNoLeakingPiiDeep } from "@cognia/redact"

import { HOOK_PII_BLOCK_REASON, redactHookText } from "./outbound"
import type { HookDecision } from "./types"

/**
 * What every rail that runs tool hooks itself does with a decision before the
 * model or a tool sees it: the sidecar's AI SDK rail and the tool host it
 * serves external agents through, and the CLI's tool-host broker. (The Claude
 * Agent SDK rail hands the decision to the SDK, which applies it.)
 */

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

/**
 * The decision as anything past the runner may see it (F24): applied before
 * the decision is logged, shown as a chat notice or returned. Every field
 * that reaches the model or a tool — the block reason, added context, a
 * rewritten input or output — is refused whole when a detector finds data
 * the redaction gate would not let leave: the call is blocked with the gate's
 * reason, and the context and both rewrites are dropped. The warnings, which
 * name a hook's stderr, are redacted one by one.
 */
export function piiSafeHookDecision(decision: HookDecision | null): HookDecision | null {
  if (!decision) return null
  const safe: HookDecision = { ...decision, warnings: decision.warnings.map(redactHookText) }
  const visible = {
    block: decision.block,
    permissionDecisionReason: decision.permissionDecisionReason,
    additionalContext: decision.additionalContext,
    updatedInput: decision.updatedInput,
    updatedToolOutput: decision.updatedToolOutput,
  }
  return hasNoLeakingPiiDeep(visible)
    ? safe
    : {
        ...safe,
        block: HOOK_PII_BLOCK_REASON,
        permissionDecisionReason: undefined,
        sdkOutput: undefined,
        additionalContext: undefined,
        updatedInput: undefined,
        updatedToolOutput: undefined,
      }
}

/**
 * The text a `PostToolUse` / `PostToolUseFailure` decision wants the model to
 * read after the output: a block reason (the tool already ran, so on these
 * events a block is feedback) and any added context.
 */
export function postToolHookFeedback(decision: HookDecision): string | undefined {
  const parts = [
    textOf(decision.block) ? `Hook feedback: ${decision.block}` : undefined,
    textOf(decision.additionalContext),
  ].filter((part): part is string => part !== undefined)
  return parts.length > 0 ? parts.join("\n\n") : undefined
}

/**
 * Append text a hook wants the model to read after a tool's output, keeping
 * the output's shape: a string grows, an MCP result gains a text block, and
 * anything else is serialized first.
 */
export function appendHookFeedback(output: unknown, feedback: string): unknown {
  if (typeof output === "string") return `${output}\n\n${feedback}`
  if (
    output &&
    typeof output === "object" &&
    Array.isArray((output as { content?: unknown }).content)
  ) {
    const result = output as { content: unknown[] }
    return { ...result, content: [...result.content, { type: "text", text: feedback }] }
  }
  let serialized: string
  try {
    serialized = JSON.stringify(output ?? null)
  } catch {
    serialized = String(output)
  }
  return `${serialized}\n\n${feedback}`
}
