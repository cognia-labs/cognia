// The workflow steps that call an operation of an imported API: one that reads
// (`action.openapi.read`) and one that changes something
// (`action.openapi.write`). Importing this file registers them; the workflow
// engine loads it through the module's manifest.
//
// They are two steps because the engine treats them differently. A read may be
// tried again like any other. A change runs once: a run has nobody to ask, so a
// person has to have allowed workflows to make it (Settings → External
// services), and when its answer is lost the run stops for somebody to look
// instead of sending it a second time.

import type { ModuleWorkflowNodesModule } from "@/lib/modules/manifest-types"
import { isRecord } from "@/lib/utils/guards"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { failedWithOutput, nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import { StepOutcomeUnknownError } from "@/lib/workflow/runtime/run-stop"
import type {
  StepExecutionContext,
  StepExecutionResult,
} from "@cognia/plugin-contract/types/workflow/visual"

const READ_KIND = "action.openapi.read"
const WRITE_KIND = "action.openapi.write"

/** Answers that say "not now": the same read may succeed a moment later. */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 425, 429, 500, 502, 503, 504])

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

/** The input as the step holds it: an object, or the text it was written as. */
function inputOf(kind: string, value: unknown): Record<string, unknown> {
  if (value === undefined || value === "") return {}
  let input = value
  if (typeof value === "string") {
    try {
      input = JSON.parse(value)
    } catch {
      // Reported below, with every other value that is not an object.
    }
  }
  if (!isRecord(input)) throw nonRetryable(`${kind} requires 'args' to be a JSON object`)
  return input
}

async function callOperation(
  ctx: StepExecutionContext,
  kind: typeof READ_KIND | typeof WRITE_KIND
): Promise<StepExecutionResult> {
  const connectionId = text(ctx.params.connectionId)
  const operationId = text(ctx.params.operationId)
  if (!connectionId) throw nonRetryable(`${kind} requires 'connectionId'`)
  if (!operationId) throw nonRetryable(`${kind} requires 'operationId'`)
  const guarded = guardWorkflowEgress({
    securityContext: ctx.securityContext,
    sink: "remote-tool",
    requestedMode: ctx.params.piiGate as "block" | "redact" | undefined,
    value: inputOf(kind, ctx.params.args),
  })
  const [{ getOpenApiService }, { callOpenApiOperation, OpenApiOutcomeError }] = await Promise.all([
    import("@/lib/external-services/openapi/services"),
    import("@/lib/external-services/openapi/call"),
  ])
  const service = await getOpenApiService(connectionId)
  const risk = service?.provider.operations.find(
    (operation) => operation.operationId === operationId
  )?.risk
  if (risk && (risk === "read") !== (kind === READ_KIND)) {
    throw nonRetryable(
      `"${operationId}" was reviewed as ${risk}; use the ${risk === "read" ? READ_KIND : WRITE_KIND} step`
    )
  }
  let result: Awaited<ReturnType<typeof callOpenApiOperation>>
  try {
    result = await callOpenApiOperation({
      connectionId,
      operationId,
      args: guarded.value,
      caller: { surface: "workflow", workflowId: ctx.workflowId, runId: ctx.runId },
      signal: ctx.signal,
    })
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error))
    if (!(error instanceof OpenApiOutcomeError)) {
      throw Object.assign(cause, { retryable: false })
    }
    if (kind === WRITE_KIND) throw new StepOutcomeUnknownError(cause.message, { cause })
    throw cause
  }
  const output = {
    connectionId,
    operationId,
    status: result.status,
    ok: result.ok,
    headers: result.headers,
    data: result.data,
    ...(result.mismatches ? { mismatches: result.mismatches } : {}),
    ...(result.omittedContentType ? { omittedContentType: result.omittedContentType } : {}),
    ...(guarded.redacted ? { piiRedacted: true } : {}),
  }
  if (result.ok) return { output }
  const message = `${operationId} failed with status ${result.status}`
  throw TRANSIENT_STATUSES.has(result.status)
    ? Object.assign(new Error(message), { stepOutput: output })
    : failedWithOutput(message, output)
}

registerNodeExecutor({
  kind: READ_KIND,
  typeVersion: 1,
  execute: (ctx) => callOperation(ctx, READ_KIND),
})
registerNodeExecutor({
  kind: WRITE_KIND,
  typeVersion: 1,
  retryable: false,
  execute: (ctx) => callOperation(ctx, WRITE_KIND),
})

export const workflowNodeKinds: ModuleWorkflowNodesModule["workflowNodeKinds"] = [
  READ_KIND,
  WRITE_KIND,
]
