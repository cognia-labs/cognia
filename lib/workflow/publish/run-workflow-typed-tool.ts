/**
 * Shared execution core for the typed workflow runner.
 *
 * Resolves a published workflow by name/id, validates the caller's `input`
 * against the declared input schema, runs the graph, and validates the output
 * against the declared output schema. Extracted from
 * `plugins/workflow-ai/src/tools/run-typed-tools.ts` so the same behavior
 * backs BOTH surfaces:
 *   1. the `cognia-workflow-ai` plugin registration (primary), and
 *   2. the skills→tools fallback in `lib/plugin/bridge/agent-tool-dispatch.ts` used when
 *      a `kind:"workflow"` skill is active but the plugin is disabled.
 *
 * Every failure mode returns a structured `{ ok: false, error }` envelope —
 * never throws — so the model can read the reason and self-correct.
 */

import { getWorkflowRun } from "@/lib/db/workflows"
import { getWorkflowVersion } from "@/lib/db/workflow-deployments"
import { isActiveWorkflowRunStatus } from "@/lib/workflow/runtime/run-admission"
import { authorityParentRunId } from "@/lib/execution/acting-authority"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { resolveWorkflowByNameOrId } from "@/lib/workflow/library/lookup"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import {
  executeDeployedWorkflow,
  WorkflowAdmissionError,
} from "@/lib/workflow/runtime/execution-authority"
import { originOfCaller, type CallerOrigin } from "@/lib/workflow/runtime/run-origin"
import type { RunWorkflowTypedResult } from "@cognia/plugin-contract/lib/workflow/publish/run-workflow-typed-tool"
export type { RunWorkflowTypedResult } from "@cognia/plugin-contract/lib/workflow/publish/run-workflow-typed-tool"

function summariesToBullets(candidates: Array<{ name: string; description?: string }>): string {
  return candidates
    .map((c, i) => `${i + 1}. ${c.name}${c.description ? ` — ${c.description}` : ""}`)
    .join("\n")
}

export async function executeRunWorkflowTyped(
  args: Record<string, unknown>,
  context?: Pick<
    PersonalCredentialContext,
    "sessionId" | "executionRunId" | "executionRunReserved" | "executionRunParentId"
  > & { signal?: AbortSignal },
  /** What the run takes over; worked out from `context` when the caller does not know it. */
  startedIn?: CallerOrigin
): Promise<RunWorkflowTypedResult> {
  try {
    const name = String(args.name ?? "").trim()
    if (name.length === 0) {
      return { ok: false, error: { code: "invalid-name", message: "name is required" } }
    }

    const lookup = await resolveWorkflowByNameOrId(name)
    if (!lookup.ok && lookup.reason === "not-found") {
      return {
        ok: false,
        error: {
          code: "workflow-not-found",
          message: `No workflow named "${name}". Call wf_list_workflows to see what's available.`,
        },
      }
    }
    if (!lookup.ok && lookup.reason === "ambiguous") {
      return {
        ok: false,
        error: {
          code: "workflow-ambiguous",
          message: `"${name}" matches ${lookup.candidates.length} workflows. Ask the user to pick one:\n${summariesToBullets(lookup.candidates)}`,
          detail: { candidates: lookup.candidates },
        },
      }
    }
    if (!lookup.ok) throw new Error("unreachable")

    const input = (args.input as Record<string, unknown> | undefined) ?? {}
    context?.signal?.throwIfAborted()
    let execution: Pick<Awaited<ReturnType<typeof executeDeployedWorkflow>>, "result" | "version">
    if (args.runId !== undefined) {
      const runId = typeof args.runId === "string" ? args.runId.trim() : ""
      const row = runId ? await getWorkflowRun(runId) : undefined
      if (
        !row ||
        row.workflowId !== lookup.workflowId ||
        row.executionBinding?.entrypoint !== "agent-tool" ||
        row.executionBinding.caller !== "wf_run_workflow_typed" ||
        !row.versionId
      ) {
        return {
          ok: false,
          error: { code: "run-not-found", message: "No matching workflow tool run." },
        }
      }
      const version = await getWorkflowVersion(row.versionId)
      if (!version)
        return {
          ok: false,
          runId,
          status: row.status,
          error: { code: "version-not-found", message: "The published version is unavailable." },
        }
      execution = {
        version,
        result: { runId, status: row.status, output: row.output, error: row.error },
      }
    } else {
      const parentRunId = await authorityParentRunId(context)
      const caller = startedIn ?? (await originOfCaller(context?.executionRunId))
      execution = await executeDeployedWorkflow({
        ...(context?.signal ? { signal: context.signal } : {}),
        workflowId: lookup.workflowId,
        entrypoint: "agent-tool",
        caller: "wf_run_workflow_typed",
        ...(parentRunId ? { authorityParentRunId: parentRunId } : {}),
        ...(typeof args.idempotencyKey === "string" && args.idempotencyKey.trim()
          ? { idempotencyKey: args.idempotencyKey.trim() }
          : {}),
        triggerKind: "trigger.manual",
        payload: { input, source: "api" },
        origin: {
          ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
          ...caller?.origin,
        },
        ...(caller?.projectId ? { projectId: caller.projectId } : {}),
      })
    }
    const result = execution.result
    const receipt = { runId: result.runId, status: result.status }
    if (isActiveWorkflowRunStatus(result.status)) {
      return {
        ok: true,
        ...receipt,
        workflowName: execution.version.name,
        workflowId: execution.version.workflowId,
        output: undefined,
      }
    }
    if (result.status !== "succeeded") {
      return {
        ok: false,
        ...receipt,
        error: {
          code: "run-failed",
          message: result.error?.message ?? "workflow run failed",
        },
      }
    }

    const outputSchema = execution.version.interface.outputSchema
    if (outputSchema && Object.keys(outputSchema).length > 0) {
      const v = validateAgainstJsonSchema(outputSchema, result.output)
      if (!v.ok) {
        return {
          ok: false,
          ...receipt,
          error: {
            code: "output-schema-violation",
            message: `the workflow output did not match its declared schema: ${v.errors.join("; ")}`,
            detail: { output: result.output },
          },
        }
      }
    }

    return {
      ok: true,
      workflowId: execution.version.workflowId,
      workflowName: execution.version.name,
      ...receipt,
      output: result.output,
    }
  } catch (err) {
    if (err instanceof WorkflowAdmissionError) {
      if (err.code === "deployment-not-found") {
        return {
          ok: false,
          error: {
            code: "not-published",
            message: err.message,
          },
        }
      }
      return {
        ok: false,
        error: { code: err.code, message: err.message, detail: err.detail },
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: { code: "tool-execution-failed", message } }
  }
}
