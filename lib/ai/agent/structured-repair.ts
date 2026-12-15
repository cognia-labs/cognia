import type { ExecuteAgentUsage } from "./agent-executor"
import { renderPromptTemplate } from "@/lib/prompts/template"
import { definePrompt } from "@/lib/prompts/types"

/**
 * The repair turn of the single schema auto-fix retry: protocol text,
 * visible in the Prompt Center and never editable (ADR-0236). It is rendered
 * straight from the definition rather than through the resolver, which an
 * inspect-only entry does not need: this module is bundled into the MCP
 * sidecar, which must not pull in the override snapshot's account store.
 */
export const SCHEMA_REPAIR_PROMPT = definePrompt({
  id: "developer.workflow.schema-repair",
  contractVersion: 1,
  kind: "protocol",
  group: "developer",
  operation: "inspect-only",
  scopes: [],
  activation: "next-operation",
  risk: "protocol",
  hosts: ["app", "cli"],
  variables: [{ name: "errors", required: true, maxChars: 1_000_000 }],
  outputContract:
    "Appended to the re-prompt of the one auto-fix retry after a reply fails the output schema; {{errors}} is one indented `- path: message` line per violation.",
  consumers: ["lib/workflow/nodes/ai/schema-validate.ts", "lib/plugin/agent-sdk/run.ts"],
  defaultBody:
    "Your previous reply did not satisfy the required output schema:\n{{errors}}\nReturn ONLY corrected JSON that satisfies the schema.",
})

/**
 * Build the corrective snippet appended to the re-prompt on the single
 * auto-fix retry. Kept terse — the model already has the schema in its system
 * instruction; this only points at what was wrong.
 */
export function summarizeZodError(errors: string[]): string {
  if (errors.length === 0) return ""
  const lines = errors.map((e) => `  - ${e}`).join("\n")
  return renderPromptTemplate(SCHEMA_REPAIR_PROMPT, SCHEMA_REPAIR_PROMPT.defaultBody, {
    errors: lines,
  })
}

/**
 * Two model calls' usage summed (the structured auto-fix retry is billed too).
 * A cost survives only when every call reported one; otherwise the sum would
 * pass off a partial figure as the turn's price, so the step is priced from
 * its tokens instead.
 */
export function addAgentUsage(
  total: ExecuteAgentUsage | undefined,
  next: ExecuteAgentUsage
): ExecuteAgentUsage {
  if (!total) return { ...next }
  const sum = (a: number | undefined, b: number | undefined) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
  const cacheReadTokens = sum(total.cacheReadTokens, next.cacheReadTokens)
  const cacheCreationTokens = sum(total.cacheCreationTokens, next.cacheCreationTokens)
  const costUsd =
    total.costUsd !== undefined && next.costUsd !== undefined
      ? total.costUsd + next.costUsd
      : undefined
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    totalTokens: total.totalTokens + next.totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}
