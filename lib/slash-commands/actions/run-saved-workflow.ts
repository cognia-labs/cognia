/**
 * `/workflow <name | id> [--input value]` — run a saved workflow from the MAIN
 * chat.
 *
 * Unlike the editor-only Workflow Copilot commands (`actions/workflow.ts`),
 * this one is available everywhere. It resolves the workspace's workflows,
 * refreshes a playbook-derived match from its playbook (the `fresh-workflows`
 * port), fires `runWorkflow` (a `trigger.manual` event, `triggeredBy.source: "chat"`)
 * fire-and-forget, and drops a result chip into the transcript. Live progress
 * is reported by the global `WorkflowRunToaster`.
 *
 * Start inputs are given as `--name value` (`lib/workflow/definition/input-args.ts`);
 * a workflow that declares some asks for what the line leaves out.
 *
 * Output strings are plain English by repo convention (slash-command system
 * messages aren't next-intl-localized — see `actions/workflow.ts`).
 */

import type { SlashContext } from "../builtin"
import type { InputArgError } from "@/lib/workflow/definition/input-args"
import {
  declaredInputs,
  derivePublishedInterface,
} from "@/lib/workflow/definition/published-interface"
import { askRunInputs, canAskRunInputs } from "@/lib/workflow/runs/run-inputs-request"
import type { TriggerEvent, WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

/** Pure matcher: exact id, exact name (case-insensitive), then name substring. */
export function matchWorkflows(workflows: WorkflowRow[], query: string): WorkflowRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const byId = workflows.find((w) => w.id.toLowerCase() === q)
  if (byId) return [byId]
  const exactName = workflows.filter((w) => w.name.toLowerCase() === q)
  if (exactName.length > 0) return exactName
  return workflows.filter((w) => w.name.toLowerCase().includes(q))
}

const USAGE = "`/workflow <name | id> [--input value]`"

function describeError(error: InputArgError): string {
  switch (error.code) {
    case "unknown-input":
      return `\`--${error.name}\` is not one of its inputs.`
    case "missing-value":
      return `\`--${error.name}\` needs a value.`
    case "wrong-type":
      return `\`--${error.name}\` takes a value of type ${error.expected}.`
    case "not-an-option":
      return `\`--${error.name}\` takes one of: ${error.options.map((o) => `\`${o}\``).join(", ")}.`
    case "does-not-fit":
      return `\`--${error.name}\` does not fit: ${error.detail}.`
  }
}

function listInputs(schema: Record<string, unknown> | undefined): string {
  const inputs = declaredInputs(schema)
  if (inputs.length === 0) return "It takes no inputs."
  return [
    "Its inputs:",
    ...inputs.map(({ name, type, options, required }) => {
      const takes = options?.map(String).join(" | ") ?? type
      return `- \`--${name}\` (${takes}${required ? ", required" : ""})`
    }),
  ].join("\n")
}

function listMatches(workflows: WorkflowRow[]): string {
  if (workflows.length === 0) {
    return "No saved workflows yet. Create one in the Workflows section first."
  }
  const lines = workflows
    .slice(0, 25)
    .map((w) => `- \`${w.name}\` — ${w.nodes.length} nodes (id: \`${w.id}\`)`)
  return [
    `Usage: ${USAGE} — run a saved workflow from chat.`,
    "",
    "Available workflows:",
    ...lines,
  ].join("\n")
}

export async function handleRunWorkflow(ctx: SlashContext): Promise<void> {
  if (ctx.chatStatus === "streaming" || ctx.chatStatus === "awaiting_approval") {
    ctx.pushSystemMessage(
      "Can't start a workflow while a turn is in progress. Try again once it settles."
    )
    return
  }

  const { listWorkflows } = await import("@/lib/db/workflows")
  const workflows = await listWorkflows()

  const { parseInputArgs, splitInputArgs } = await import("@/lib/workflow/definition/input-args")
  const { target: query, args } = splitInputArgs(ctx.args)
  if (!query) {
    ctx.pushSystemMessage(listMatches(workflows))
    return
  }

  const matches = matchWorkflows(workflows, query)
  if (matches.length === 0) {
    ctx.pushSystemMessage(`No workflow matches \`${query}\`.\n\n${listMatches(workflows)}`)
    return
  }
  if (matches.length > 1) {
    ctx.pushSystemMessage(
      [
        `\`${query}\` is ambiguous — it matches ${matches.length} workflows:`,
        "",
        ...matches.slice(0, 25).map((w) => `- \`${w.name}\` (id: \`${w.id}\`)`),
        "",
        "Re-run `/workflow` with a more specific name or the id.",
      ].join("\n")
    )
    return
  }

  // A playbook-derived row runs what its playbook compiles to now, never the
  // copy stored when it was last opened (ADR-0254 §2).
  const { readFreshWorkflow } = await import("@/lib/workflow/library/fresh-workflow")
  const fresh = await readFreshWorkflow(matches[0].id)
  if (fresh.status === "not-found") {
    ctx.pushSystemMessage(`Workflow \`${matches[0].name}\` no longer exists.`)
    return
  }
  if (fresh.status === "source-unavailable") {
    ctx.pushSystemMessage(
      `Workflow \`${matches[0].name}\` can't run: the playbook it follows (\`${fresh.workflow.derivedFrom?.skillId ?? matches[0].id}\`) no longer compiles. Fix the playbook, or detach a copy in the editor.`
    )
    return
  }
  if (fresh.dormantSteps > 0) {
    ctx.pushSystemMessage(
      `Workflow \`${matches[0].name}\` can't run yet: ${fresh.dormantSteps} of its playbook's steps are not runnable in this version.`
    )
    return
  }
  const workflow = fresh.workflow

  const schema = derivePublishedInterface(workflow).inputSchema
  const parsed = parseInputArgs(args, schema)
  if (!parsed.ok) {
    ctx.pushSystemMessage(
      `Workflow \`${workflow.name}\` was not started: ${describeError(parsed.error)}\n\n${listInputs(schema)}`
    )
    return
  }
  let inputs: Record<string, unknown> | undefined = parsed.values
  if (!parsed.complete && schema && declaredInputs(schema).length > 0) {
    if (!canAskRunInputs()) {
      ctx.pushSystemMessage(
        `Workflow \`${workflow.name}\` was not started: give its inputs as ${USAGE}.\n\n${listInputs(schema)}`
      )
      return
    }
    inputs = await askRunInputs({ name: workflow.name, schema, entered: parsed.values })
    if (!inputs) return
  }

  const { runWorkflow } = await import("@/lib/workflow/runtime/orchestrator")
  const trigger: TriggerEvent = {
    workflowId: workflow.id,
    kind: "trigger.manual",
    payload: inputs,
    originAt: Date.now(),
  }
  // Fire-and-forget — the global toaster reports progress; swallow rejections so
  // an orchestrator failure doesn't surface as an unhandled rejection.
  void runWorkflow({
    workflow,
    trigger,
    triggeredBy: { source: "chat" },
    ...(ctx.activeSessionId ? { origin: { sessionId: ctx.activeSessionId } } : {}),
  }).catch(() => undefined)

  ctx.pushSystemMessage({
    kind: "slash-result",
    commandId: "workflow",
    args: workflow.name,
    summary: `Started workflow “${workflow.name}”. Watch the toast for progress.`,
  })
}
