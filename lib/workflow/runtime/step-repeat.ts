/**
 * Whether a step may run again when nobody knows what its last attempt did: it
 * was cut off when the process died, or it failed in a way that does not say
 * whether the work took effect.
 *
 * The step's own declaration decides first. A step that may not be retried
 * (`retryable: false`) is not run again either, unless it is listed in
 * {@link RESUMES} because running it again waits, reads, or finds what the
 * first attempt left. Any other step is run again, unless it is listed in
 * {@link SECOND_EFFECT} because doing it twice leaves two of something.
 *
 * The retry policy a step inherits from its workflow is a default, not a
 * statement about the step, so it does not repeat a second effect. A retry set
 * on the step itself is its author saying that the step may run again. A plugin
 * tool is the exception: whether it repeats is its plugin's to declare. So is a
 * plugin's own step without such a retry: nobody here knows what it does.
 */

import { sha256Uuid } from "@cognia/plugin-contract/lib/share/hash"
import type { NodeExecutorRegistration } from "@cognia/plugin-contract/lib/workflow/nodes/registry"
import type {
  StepExecutionContext,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"

type Params = Record<string, unknown>
type When = true | ((params: Params) => boolean)

/** Steps that may not be retried but pick up where an interrupted attempt stopped. */
const RESUMES: Record<string, When> = {
  // Wait on a durable request, or wait again.
  "action.approval.request": true,
  "action.humanInput.request": true,
  "action.connector.waitReply": true,
  "action.terminal.waitForExit": true,
  // Carry an id or key made from the run and the step.
  "action.session.appendMessage": true,
  "action.notify.send": true,
  "action.media.generateVideo": true,
  // Ask teammates for a verdict. A Squad that is recovered asks again.
  "pattern.adversarial-verify": true,
  "pattern.completeness-critic": true,
  "pattern.judge-panel": true,
  "pattern.loop-until-dry": true,
  "pattern.multi-modal-sweep": true,
  "pattern.synthesize": true,
  // Write the same content to the same place.
  "action.editor.saveAll": true,
  "knowledge.source": true,
  "knowledge.publish": true,
  // Read, compute, or only change what is on screen.
  "action.agent.turn": (params) => params.toolsEnabled === false,
  "action.desktop.expandElement": true,
  "action.desktop.queryElements": true,
  "action.editor.open": true,
  "action.editor.readActive": true,
  "action.editor.reveal": true,
  "action.editor.showDiff": true,
  "action.mobile.camera": true,
  "action.mobile.location": true,
  "action.mobile.notify": true,
  "action.mobile.scanBarcode": true,
  "action.pet.deliver": true,
  "action.team.task.review": true,
  "action.terminal.readRecent": true,
  "ai.browserModel": true,
  // The shell an interrupted run opened died with the process.
  "action.terminal.session.close": true,
  "action.terminal.session.open": true,
}

/** Kinds that do no work of their own: they wait, and wait again when run again. */
const ONLY_WAITS: ReadonlySet<string> = new Set([
  "action.approval.request",
  "action.connector.waitReply",
  "action.humanInput.request",
  "action.terminal.waitForExit",
  "flow.wait",
])

/** Whether stopping the step loses nothing, because it was only waiting. */
export function onlyWaits(kind: string): boolean {
  return ONLY_WAITS.has(kind)
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"])

const unnamed = (key: string) => (params: Params) =>
  typeof params[key] !== "string" || !params[key].trim()

/** Whether an HTTP step asks for something that one more request would do again. */
export function repeatsHttpEffect(params: Params): boolean {
  const method = typeof params.method === "string" ? params.method.toUpperCase() : "GET"
  if (IDEMPOTENT_METHODS.has(method)) return false
  const headers = (params.headers ?? {}) as Record<string, unknown>
  return !Object.keys(headers).some((name) => name.toLowerCase() === "idempotency-key")
}

/** Retryable steps whose work, done twice, leaves two of something. */
const SECOND_EFFECT: Record<string, When> = {
  "action.character.create": true,
  "action.connector.draft": true,
  "action.connector.forward": true,
  "action.fs.write": (params) => params.mode === "append",
  "action.git.commit": true,
  "action.goal.create": true,
  "action.goal.decomposeSubgoals": true,
  "action.goal.template.createGoal": true,
  "action.goal.template.upsert": unnamed("templateId"),
  "action.issue.comment": true,
  "action.issue.create": true,
  "action.mcp.invokeTool": true,
  "action.plan.create": true,
  "action.scheduler.event.trigger": true,
  "action.scheduler.task.backfill": true,
  "action.scheduler.task.create": true,
  "action.scheduler.task.import": true,
  "action.scheduler.task.runNow": true,
  "action.skill.upsert": unnamed("skillId"),
  "action.team.create": true,
  "action.team.run": true,
  "io.http": repeatsHttpEffect,
}

/** The kinds named above, for the test that keeps them in step with the registry. */
export const REPEAT_RULES = { RESUMES, SECOND_EFFECT }

const holds = (when: When | undefined, params: Params): boolean =>
  typeof when === "function" ? when(params) : when === true

/** Only a plugin tool takes a promise to answer: its plugin has to be asked. */
export function mayRunAgain(
  reg: Pick<NodeExecutorRegistration, "kind" | "retryable" | "pluginId">,
  node: Pick<WorkflowNode, "data">,
  params: Params
): boolean | Promise<boolean> {
  if (reg.retryable === false) return holds(RESUMES[reg.kind], params)
  if (reg.kind === "action.plugin.invoke") {
    return import("@/lib/plugin/core/invoke-plugin-tool").then(({ isPluginToolRepeatable }) =>
      isPluginToolRepeatable(String(params.pluginId), String(params.toolName))
    )
  }
  if ((node.data.errorHandling?.retry?.maxRetries ?? 0) > 0) return true
  if (reg.pluginId) return reg.retryable === true
  return !holds(SECOND_EFFECT[reg.kind], params)
}

/**
 * Identity of the work a step does. It is the same for every attempt at that
 * work, also in a run that continues a failed one and in the runs such a step
 * calls.
 */
export function stepOperationId({
  lineage,
  runId,
  stepKey,
  stepId,
}: Pick<StepExecutionContext, "lineage" | "runId" | "stepKey" | "stepId">): Promise<string> {
  return sha256Uuid(JSON.stringify([lineage?.operation?.scope ?? runId, stepKey ?? stepId]))
}
