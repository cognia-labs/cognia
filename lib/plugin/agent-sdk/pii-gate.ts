/**
 * PII-redaction tool-permission gate for the plugin Agent SDK.
 *
 * Returns a {@link PluginToolPermissionFn} that, instead of hard-denying a tool
 * call, rewrites every string-valued argument through the twin ingest redactor
 * (`packages/redact/src/index.ts`) and lets the call proceed with placeholders
 * substituted (`<EMAIL_001>`, `<API_KEY_002>`, …). This mirrors the sidecar's
 * rewrite-capable `canUseTool` contract (`{ behavior: "allow", updatedInput }`)
 * and reuses the same redactor the Twin / Goal / Connector paths gate on.
 */

import { redactValueDeep } from "@/lib/plugin/api/plugin-pii-gate"
import type {
  PluginToolPermissionFn,
  PluginToolPermissionResult,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"

export interface PiiRedactionGateOptions {
  /**
   * Extra name hints fed to the redactor (chat speakers, known employee names).
   * The base redactor only redacts names it is explicitly told about.
   */
  nameHints?: string[]
  /**
   * Called whenever a tool argument was rewritten, with the count of distinct
   * placeholders introduced for that call. Best-effort telemetry hook.
   */
  onRedact?: (toolName: string, redactedCount: number) => void
}

/**
 * Build a permission gate that redacts PII out of tool-call arguments.
 *
 * @example
 *   ctx.agent.run(prompt, { canUseTool: createPiiRedactionGate() })
 */
export function createPiiRedactionGate(
  options: PiiRedactionGateOptions = {}
): PluginToolPermissionFn {
  const nameHints = options.nameHints ?? []
  return (toolName, input): PluginToolPermissionResult => {
    const counter = { count: 0 }
    const updated = redactValueDeep(input, { nameHints, counter }) as Record<string, unknown>
    if (counter.count > 0) {
      options.onRedact?.(toolName, counter.count)
      return { behavior: "allow", updatedInput: updated }
    }
    // Nothing to rewrite — allow unchanged (no `updatedInput` so the caller
    // keeps the original reference).
    return { behavior: "allow" }
  }
}
