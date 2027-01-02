/**
 * Step executor — runs one node, with retries, timeout, and idempotency.
 * The orchestrator owns the queue + edge logic; this module owns "given a
 * resolved context, run the executor and persist the result".
 */

import { runPersonalEgressOperation } from "@/lib/execution/personal-egress"
import type {
  StepExecutionContext,
  StepExecutionResult,
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
  WorkflowRetryPolicy,
  WorkflowRunLineage,
  WorkflowRunOrigin,
  WorkflowRunSecurityContext,
  WorkflowStepFinding,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { NodeExecutorRegistration } from "@cognia/plugin-contract/lib/workflow/nodes/registry"
import { nanoid } from "nanoid"
import type { WorkflowExecutionBinding } from "@cognia/plugin-contract/types/workflow/deployment"
import { getExecutor } from "@/lib/workflow/nodes/registry"
import { loadModuleWorkflowNodes } from "@/lib/workflow/nodes/module-nodes"
import { retiredNodeKind } from "@/lib/workflow/nodes/retired-kinds"
import { resolveDeep, type ExpressionScope } from "./expression"
import { IdempotencyCache } from "./idempotency"
import type { RunLogger, StepEventMeta, StepFailureDetail } from "./event-log"
import { recordedOutput } from "./observations"
import { describeStepError, recordStepInputs } from "./step-event-payload"
import type { SecretResolver } from "./secret-resolver"
import { createStreamSink } from "./stream-sink"
import { isLeaseLostError } from "./run-lease"
import { assertCircuitClosed, recordCircuitFailure, recordCircuitSuccess } from "./circuit-breaker"
import { validatePluginParams } from "@/lib/workflow/nodes/plugin-params"
import { validateNodeParams } from "@/lib/workflow/nodes/validate-params"
import { nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { keepItemExpressions, withItemScope } from "@/lib/workflow/nodes/shared/item-expressions"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import { setDeadlineTimer } from "@/lib/utils/long-timer"
import { decisionInOutput, outputHandlesFor } from "@/lib/workflow/editor/node-handles"
import {
  endsRun,
  isRetryableError,
  leavesWorkOpen,
  needsHuman,
  recordRepeatable,
  RunStoppedError,
  StepOutcomeUnknownError,
  StepRecordError,
} from "./run-stop"
import { mayRunAgain, onlyWaits } from "./step-repeat"
import { authorizeTarget, checkedTarget } from "./target-authorization"

export interface RunStepInput {
  workflow: VisualWorkflow
  node: WorkflowNode
  trigger: TriggerEvent
  upstream: Record<string, unknown>
  /** What arrived over the step's own connections, where that is not `upstream`. */
  inputs?: Record<string, unknown>
  runId: string
  /** Aborts when the run stops, or is about to wait for a person. */
  signal: AbortSignal
  /**
   * Aborts when even the work in progress has to stop. Without it `signal`
   * does. A run about to wait for a person aborts only `signal`: nothing new
   * starts, and a step that is working ends its work first, so that the run
   * does not do it again once the person has answered.
   */
  haltSignal?: AbortSignal
  cache: IdempotencyCache
  retryPolicy: WorkflowRetryPolicy
  secretResolver: SecretResolver
  logger: RunLogger
  /**
   * When true AND the workflow has `pinData` for this node, the executor is
   * NOT invoked — the pinned value is returned as the step output (and recorded
   * in the event log like a real step). Set only for editor manual runs; never
   * for production triggers. Mirrors n8n's pin-data semantics.
   */
  honorPinData?: boolean
  /** Run-scoped agent-trace id, threaded onto the step context for AI-node spans. */
  traceId?: string
  lineage?: WorkflowRunLineage
  securityContext?: WorkflowRunSecurityContext
  /** Owning workspace, so executors can resolve a directory without a UI store. */
  projectId?: string
  /** Where the run came from; decides its directory and who may authorize a target. */
  origin?: WorkflowRunOrigin
  /** Formal-run provenance inherited by every node executor. */
  executionBinding?: WorkflowExecutionBinding
  /**
   * Extra expression idents merged over `upstream` for this step only — the
   * loop container injects `$item` / `$loop` here (see the ident fallback in
   * `expression.ts#evalToken`). Visible both to `resolveDeep` and to the
   * executor's `ctx.upstream`.
   */
  extraUpstream?: Record<string, unknown>
  /**
   * Run-shared mutable state exposed as `{{ $static.* }}`. The loop container
   * threads its accumulator object here; top-level steps default to `{}`.
   */
  staticData?: Record<string, unknown>
  /**
   * Idempotency key override. Loop iterations pass
   * `iterationCacheKey(loopId, i, node.id)` so each iteration memoizes
   * independently; defaults to `node.id`.
   */
  cacheKey?: string
  /** Iteration provenance stamped onto step start/complete event payloads. */
  iterationMeta?: { loopId: string; iterationIndex: number }
  /**
   * Outputs of every node completed so far in this run — the
   * `{{ $nodes['id'] }}` global expression scope, which `$node[...]` also
   * reads for ancestors that are not in the `upstream` map. Optional so
   * isolated callers stay unchanged.
   */
  nodesOutputs?: Record<string, unknown>
}

export interface StepExecution {
  /** Step output (cache-hit or fresh). */
  output: unknown
  /** Branch/switch decision; orchestrator uses to skip non-chosen edges. */
  decision?: string | string[]
  /**
   * Routing of a handled failure replayed from the cache (`"error"` = only the
   * error edges, `"halt"` = no outgoing edge). Fresh executions never set it:
   * a fresh failure throws, and its handler records the route itself.
   */
  route?: "error" | "halt"
  /** True iff this step came from the idempotency cache (no executor invoked). */
  fromCache: boolean
}

/**
 * How long an attempt that was told to stop (its deadline passed, the run was
 * cancelled) may take to end before its outcome counts as unknown. Until the
 * executor has actually ended, the next attempt, or the next run waiting for
 * this one's slot, could work on the same thing at the same time.
 */
let stopConfirmGraceMs = 5_000

/** Test-only: shorten the stop-confirmation grace period. */
export function __setStopConfirmGraceMsForTesting(ms: number | null): void {
  stopConfirmGraceMs = ms ?? 5_000
}

/** How long a plugin may take to look something up for its step: a target, or an outcome. */
const PLUGIN_LOOKUP_MS = 30_000

/** Writes of a completion before the run gives up on recording it. */
const RECORD_ATTEMPTS = 3
const RECORD_RETRY_MS = 100

/** Repeat only the write: the work behind it is already done. */
export async function recordCompletion(
  node: WorkflowNode,
  write: () => Promise<unknown>
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await write()
      return
    } catch (error) {
      if (attempt >= RECORD_ATTEMPTS) throw new StepRecordError(node, error)
      await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS * attempt))
    }
  }
}

export class InvalidNodeParamsError extends Error {
  readonly code = "invalid-node-params" as const
  readonly retryable = false

  constructor(node: WorkflowNode, errors: readonly string[]) {
    super(
      `Invalid params for node ${node.id} (${node.type}@${node.typeVersion}): ${errors.join("; ")}`
    )
    this.name = "InvalidNodeParamsError"
  }
}

/**
 * Run a single step, returning its output. Memoized by `(runId, stepId)`
 * via the IdempotencyCache. Retries respect the per-workflow retry policy
 * unless the executor returned a non-retryable error.
 */
/**
 * Effective retry policy for one step: the node's own
 * `data.errorHandling.retry` (n8n-style per-node setting; maxRetries = extra
 * attempts after the first) wins over the workflow-level `retryDefaults`.
 */
export function resolveStepRetryPolicy(
  node: WorkflowNode,
  workflowDefault: WorkflowRetryPolicy
): WorkflowRetryPolicy {
  const nodeRetry = node.data.errorHandling?.retry
  if (!nodeRetry) return workflowDefault
  return {
    attempts: Math.max(1, nodeRetry.maxRetries + 1),
    backoff: nodeRetry.backoff,
    baseMs: Math.max(0, nodeRetry.retryIntervalMs),
    ...(typeof nodeRetry.maxIntervalMs === "number" ? { maxMs: nodeRetry.maxIntervalMs } : {}),
  }
}

const OPAQUE_WORKFLOW_NODES = new Set([
  "io.http",
  "action.site.deploy",
  "action.site.rollback",
  "ocr.extract",
  "knowledge.source",
  "knowledge.embed",
  "knowledge.index",
  "retrieval.search",
  "action.twin.ingest",
  "action.image.info",
  "action.image.transform",
  "action.image.adjust",
  "action.image.convert",
  "action.media.generateVideo",
  "action.terminal.script",
  "action.system.terminal",
  "action.terminal.session.open",
  "action.terminal.session.run",
])

export async function executeWorkflowEgress<T>(
  ctx: StepExecutionContext,
  processUnproven: boolean,
  execute: (ctx: StepExecutionContext) => Promise<T>
): Promise<T> {
  return runPersonalEgressOperation(
    { executionRunId: `execution:workflow:${ctx.runId}` },
    () => execute(ctx),
    processUnproven
  )
}

/**
 * Execution identity of the attempt a thrown step error came from, so a caller
 * that turns the failure into a handled output (`step_completed` after
 * `step_failed`) can attribute it to that same execution instance.
 */
const failedExecutionMeta = new WeakMap<object, StepEventMeta>()

export function stepExecutionMetaOf(err: unknown): StepEventMeta | undefined {
  return err !== null && typeof err === "object" ? failedExecutionMeta.get(err) : undefined
}

/**
 * Whether the step ended because its run stopped, and not by its own failure.
 * While a run only waits for the steps still working before it parks for a
 * person, a step that fails has failed like any other.
 */
export function stoppedWithRun(
  err: unknown,
  { signal, haltSignal }: Pick<RunStepInput, "signal" | "haltSignal">
): boolean {
  if (!signal.aborted) return false
  if (!haltSignal || haltSignal.aborted || !needsHuman(signal.reason)) return true
  return err instanceof RunStoppedError || stepExecutionMetaOf(err) === undefined
}

/** The failure a step ended with in an earlier attempt of the run, as it was recorded. */
function recordedFailure({ message, name, code }: StepFailureDetail): Error {
  if (name === "StepOutcomeUnknownError") return new StepOutcomeUnknownError(message)
  return Object.assign(new Error(message), {
    name: name ?? "Error",
    retryable: false,
    ...(code ? { code } : {}),
  })
}

/** A plugin's answer about an earlier attempt; throws when it is none. */
function checkedFinding(answer: unknown, node: WorkflowNode): WorkflowStepFinding {
  const said = answer as { state?: unknown; result?: unknown } | null | undefined
  if (said?.state === "not-done" || said?.state === "unknown") return { state: said.state }
  const result = said?.state === "done" ? said.result : undefined
  if (typeof result === "object" && result !== null && "output" in result)
    return { state: "done", result: result as StepExecutionResult }
  throw new Error(`The plugin of step ${node.id} (${node.type}) gave no outcome for it`)
}

function newStepExecutionId(): string {
  return `wf-step_${nanoid()}`
}

/** Pinned data that stands in for a routing step without naming its route. */
export class PinnedRouteMissingError extends Error {
  readonly code = "pinned_route_missing" as const
  readonly retryable = false

  constructor(node: WorkflowNode, routes: readonly string[]) {
    super(
      `The pinned data of step ${node.id} (${node.type}) does not say which branch to take ` +
        `(${routes.join(", ")}). Pin a result of the step again, or unpin it.`
    )
    this.name = "PinnedRouteMissingError"
  }
}

/** The route the pinned output of a step stands for; throws when it names none. */
function pinnedRouting(workflow: VisualWorkflow, node: WorkflowNode, output: unknown) {
  const shape = { kind: node.type, params: node.data.params }
  const decision = decisionInOutput(shape, output)
  const routes = outputHandlesFor(shape)?.map((handle) => handle.id)
  if (
    routes &&
    (decision === undefined || !routes.includes(decision)) &&
    workflow.edges.some((edge) => edge.source === node.id)
  )
    throw new PinnedRouteMissingError(node, routes)
  return decision !== undefined ? { decision } : {}
}

/**
 * The result a step (or a loop as a whole) already has: remembered from this
 * run, or pinned by an editor run. A pinned value stands in for the execution,
 * so downstream steps and the data view see it and the run timeline records a
 * normal started/completed pair. `undefined` when the step has to run.
 */
export async function resultWithoutRunning(
  input: Pick<
    RunStepInput,
    "workflow" | "node" | "cache" | "logger" | "honorPinData" | "iterationMeta"
  > & { cacheKey: string }
): Promise<StepExecution | undefined> {
  const { workflow, node, cache, cacheKey, logger } = input
  if (cache.has(cacheKey)) {
    return { output: cache.get(cacheKey), ...cache.routing(cacheKey), fromCache: true }
  }
  const pins = input.honorPinData ? workflow.pinData : undefined
  if (!pins || !Object.hasOwn(pins, node.id)) return undefined
  const output = pins[node.id]
  const meta: StepEventMeta = { ...input.iterationMeta, stepExecutionId: newStepExecutionId() }
  let routing: ReturnType<typeof pinnedRouting>
  try {
    routing = pinnedRouting(workflow, node, output)
  } catch (err) {
    await logger.stepFailed(node.id, { ...describeStepError(err), retryable: false }, meta)
    throw err
  }
  await logger.stepStarted(node.id, { pinned: true }, meta)
  cache.set(cacheKey, output, routing)
  const stepKey = cache.keyFor(cacheKey)
  await recordCompletion(node, () =>
    logger.stepCompleted(node.id, recordedOutput(node, output), meta, {
      ...routing,
      ...(stepKey !== node.id ? { cacheKey: stepKey } : {}),
    })
  )
  return { output, ...routing, fromCache: false }
}

export async function runStep(input: RunStepInput): Promise<StepExecution> {
  const { node, runId, cache, signal, logger } = input
  /**
   * Record a failure that happened before any attempt started (no executor,
   * invalid params, open breaker, aborted). It is still its own execution
   * instance, so the inspector can show it without mixing it into an attempt.
   */
  const failBeforeExecution = async (
    err: Error,
    stepExecutionId = newStepExecutionId()
  ): Promise<Error> => {
    const meta: StepEventMeta = { ...input.iterationMeta, stepExecutionId }
    await logger.stepFailed(node.id, { ...describeStepError(err), retryable: false }, meta)
    failedExecutionMeta.set(err, meta)
    return err
  }
  const retryPolicy = resolveStepRetryPolicy(node, input.retryPolicy)
  const cacheKey = input.cacheKey ?? node.id

  const settled = await resultWithoutRunning({ ...input, cacheKey })
  if (settled) return settled
  const failed = cache.failedForGood(cacheKey)
  if (failed) {
    const err = recordedFailure(failed)
    const { stepExecutionId, attempt } = failed
    failedExecutionMeta.set(err, { ...input.iterationMeta, stepExecutionId, attempt })
    throw err
  }
  // The memo key rides on the completion only when it is not the bare node id
  // (loop bodies, nested loops), so hydration can rebuild exactly this key.
  const stepKey = cache.keyFor(cacheKey)
  const replayKey = stepKey !== node.id ? { cacheKey: stepKey } : {}

  // Feature modules contribute their node families lazily (ADR-0250 §14
  // `workflowNodes`); they are registered before any lookup.
  await loadModuleWorkflowNodes()
  const reg = getExecutor(node.type, node.typeVersion)
  if (!reg) {
    // A retired kind cannot be fixed by installing a plugin from this app, so
    // it must not be reported as if it could. The editor's `kindRetired`
    // diagnostic blocks the run before it starts; this covers the paths that
    // do not go through the editor — scheduled runs, API-triggered runs, and
    // a workflow whose provider was unregistered mid-run.
    const retired = retiredNodeKind(node.type)
    const err = new Error(
      retired
        ? `Node kind ${node.type} was removed in ${retired.removedIn} and has no executor. ` +
            (retired.replacedBy
              ? `Re-author this step with ${retired.replacedBy}.`
              : retired.hasCompatPlugin
                ? `Re-author this step, or install the compatibility plugin that provides it.`
                : `Re-author this step.`)
        : `No executor registered for ${node.type}@${node.typeVersion}. ` +
            `Install the plugin that provides it, or change the node type.`
    )
    throw await failBeforeExecution(err)
  }

  // Resolve params with expression substitution before passing to the executor.
  // `extraUpstream` rides on top of the real upstream map so loop-injected
  // idents (`$item` / `$loop`) resolve through evalToken's ident fallback.
  const upstream = input.extraUpstream
    ? { ...input.upstream, ...input.extraUpstream }
    : input.upstream
  const expressionScope: ExpressionScope = {
    upstream,
    trigger: input.trigger,
    staticData: input.staticData ?? {},
    params: node.data.params as Record<string, unknown>,
    variables: input.workflow.variables ?? {},
    ...(input.nodesOutputs ? { nodes: input.nodesOutputs } : {}),
  }
  let paramsToResolve = node.data.params
  if (node.type === "action.plugin.invoke") {
    paramsToResolve = { ...paramsToResolve }
    delete paramsToResolve.argsJson
  }
  const resolvedParams = resolveDeep(paramsToResolve, expressionScope)
  const resolvedParamRecord =
    resolvedParams && typeof resolvedParams === "object" && !Array.isArray(resolvedParams)
      ? keepItemExpressions(
          node.type,
          node.data.params as Record<string, unknown>,
          resolvedParams as Record<string, unknown>
        )
      : {}
  // Built-in Zod schemas describe the authored inspector payload. Validate
  // that payload before expression substitution: a valid expression string
  // may resolve to a boolean, number, object, or array that intentionally no
  // longer matches the editor field's source type. A plugin's JSON Schema is
  // the contract of its executor, so the resolved input is judged against the
  // schema registered for this node's version.
  const catalogEntry = nodeCatalogEntry(node.type, node.typeVersion)
  const paramErrors: string[] = []
  if (catalogEntry.pluginId) {
    if (catalogEntry.paramsSchema) {
      paramErrors.push(
        ...validatePluginParams(catalogEntry.paramsSchema, resolvedParamRecord, "resolved").summary
      )
    }
  } else {
    paramErrors.push(...validateNodeParams(node.type, node.data.params).summary)
    const resolved = validateAgainstJsonSchema(catalogEntry.paramsSchema, resolvedParamRecord)
    if (!resolved.ok) paramErrors.push(...resolved.errors)
  }
  if (paramErrors.length > 0) {
    throw await failBeforeExecution(new InvalidNodeParamsError(node, paramErrors))
  }
  const recordedInputs = recordStepInputs(resolvedParamRecord)

  const baseCtx: StepExecutionContext = {
    runId,
    workflowId: input.workflow.id,
    stepId: node.id,
    ...(stepKey !== node.id ? { stepKey } : {}),
    ...(input.iterationMeta ? { iteration: input.iterationMeta } : {}),
    ...(input.executionBinding ? { executionBinding: input.executionBinding } : {}),
    ...(input.lineage ? { lineage: input.lineage } : {}),
    ...(input.securityContext ? { securityContext: input.securityContext } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    params: resolvedParamRecord,
    // Credential bindings live on the node's `data`, so `params` alone never
    // carries them; hand them over explicitly or every keyring-backed ref
    // resolves to nothing at run time.
    ...(node.data.credentialRefs ? { credentialRefs: node.data.credentialRefs } : {}),
    upstream,
    ...(input.inputs ? { inputs: input.inputs } : {}),
    trigger: input.trigger,
    signal,
    log: (level, message, payload) => void logger.log(level, message, payload, node.id),
    resolveSecret: (refId, url) => input.secretResolver.resolve(refId, url),
    ...(input.traceId ? { traceId: input.traceId } : {}),
  }
  const ctx = withItemScope(node.type, baseCtx, expressionScope)

  const interruptedId = cache.interruptedExecution(cacheKey)
  // Recorded on the attempt that was cut off, which is the one that failed.
  const failInterrupted = (stepExecutionId: string) =>
    failBeforeExecution(
      new StepOutcomeUnknownError(
        `Step ${node.id} (${node.type}) was cut off while it ran, so its outcome is unknown and ` +
          `it was not run again. Check what it did, then run the workflow again from this step ` +
          `or from the one after it.`
      ),
      stepExecutionId
    )
  const earlierAttempt = Boolean(interruptedId || input.lineage?.operation?.continues)
  const settleFirst = earlierAttempt && !(await mayRunAgain(reg, node, resolvedParamRecord))
  if (settleFirst && interruptedId && !reg.findOutcome) throw await failInterrupted(interruptedId)

  if (reg.pluginId && input.executionBinding?.dependencyLock?.plugins) {
    const [{ getPlugin }, { assertWorkflowPluginDependencyLock, WorkflowPluginLockError }] =
      await Promise.all([
        import("@/lib/db/plugins"),
        import("@/lib/workflow/runtime/plugin-dependency-lock"),
      ])
    const plugin = await getPlugin(reg.pluginId)
    if (!plugin) {
      throw new WorkflowPluginLockError(
        "plugin-not-locked",
        `Plugin executor ${reg.pluginId} is unavailable for this immutable workflow release.`
      )
    }
    assertWorkflowPluginDependencyLock(input.executionBinding, plugin)
  }

  // Circuit breaker: if this node has tripped its breaker, fail fast
  // BEFORE consuming an attempt. The CircuitOpenError is non-retryable, so it
  // flows straight through the orchestrator's onError / error-edge path.
  // What a cut-off attempt did comes first: the breaker must not hide it.
  const breaker = node.data.errorHandling?.circuitBreaker
  if (breaker && !(interruptedId && settleFirst)) {
    try {
      assertCircuitClosed(input.workflow.id, node.id)
    } catch (err) {
      throw await failBeforeExecution(err instanceof Error ? err : new Error(String(err)))
    }
  }

  // Before the first attempt, so that a person's answer takes none of the step's
  // own time and a retry does not ask again.
  if (reg.target && reg.pluginId) {
    const { pluginId, target: nameTarget } = reg
    const named = await runAttempt(node, PLUGIN_LOOKUP_MS, signal, async (lookupSignal) =>
      nameTarget({ ...ctx, signal: lookupSignal })
    )
    try {
      if (!named.ok) throw named.error
      const target = checkedTarget(named.value, node)
      if (target) {
        await authorizeTarget({
          workflow: input.workflow,
          node,
          runId,
          pluginId,
          target,
          origin: input.origin,
          signal,
        })
        ctx.target = target
      }
    } catch (err) {
      // The run's next owner asks, and logs, on its own.
      if (isLeaseLostError(err)) throw err
      if (interruptedId && settleFirst && !endsRun(err)) throw await failInterrupted(interruptedId)
      throw await failBeforeExecution(err instanceof Error ? err : new Error(String(err)))
    }
  }

  const finish = async (
    result: StepExecutionResult,
    meta: StepEventMeta
  ): Promise<StepExecution> => {
    if (!result.putOff) cache.set(cacheKey, result.output, { decision: result.decision })
    if (breaker) recordCircuitSuccess(input.workflow.id, node.id)
    await recordCompletion(node, () =>
      // Enqueued together, so they land in one transaction: the executor's
      // own logs first, then the completion they belong to.
      Promise.all([
        ...(result.logs ?? []).map((entry) =>
          logger.log(entry.level, entry.message, entry.payload, node.id, meta)
        ),
        // The decision is written WITH the output: a resume that replays this
        // step must route exactly as this execution did.
        logger.stepCompleted(node.id, recordedOutput(node, result.output), meta, {
          // Work put off is recorded under a key no later pass looks up.
          ...(result.putOff ? { cacheKey: `${stepKey}#put-off` } : replayKey),
          ...(result.decision !== undefined ? { decision: result.decision } : {}),
        }),
      ])
    )
    return { output: result.output, decision: result.decision, fromCache: false }
  }

  /** What an attempt did that left no result, as far as its plugin can tell. */
  const lookUpOutcome = async (
    findOutcome: NonNullable<NodeExecutorRegistration["findOutcome"]>,
    meta: StepEventMeta
  ): Promise<WorkflowStepFinding> => {
    const looked = await runAttempt(node, PLUGIN_LOOKUP_MS, signal, async (lookupSignal) =>
      checkedFinding(await findOutcome({ ...ctx, signal: lookupSignal }), node)
    )
    if (!looked.ok && isLeaseLostError(looked.error)) throw looked.error
    const finding: WorkflowStepFinding = looked.ok ? looked.value : { state: "unknown" }
    await logger.log(
      finding.state === "unknown" ? "warn" : "info",
      {
        done: `step ${node.id}: an earlier attempt had done its work; its result was taken over`,
        "not-done": `step ${node.id}: an earlier attempt had not done its work`,
        unknown: `step ${node.id}: what an earlier attempt did could not be told`,
      }[finding.state],
      looked.ok ? undefined : { error: describeStepError(looked.error).message },
      node.id,
      meta
    )
    return finding
  }

  if (settleFirst && reg.findOutcome) {
    const meta: StepEventMeta = {
      ...input.iterationMeta,
      stepExecutionId: interruptedId ?? newStepExecutionId(),
    }
    const finding = await lookUpOutcome(reg.findOutcome, meta)
    if (finding.state === "done") {
      if (!interruptedId)
        await logger.stepStarted(node.id, { ...recordedInputs, ...replayKey }, meta)
      return finish(finding.result, meta)
    }
    // A run that continues another one was started by somebody who had looked.
    if (interruptedId && finding.state === "unknown") throw await failInterrupted(interruptedId)
  }

  let attempt = 0

  while (true) {
    attempt += 1
    if (signal.aborted) throw await failBeforeExecution(new RunStoppedError())

    const stepExecutionId = newStepExecutionId()
    const executionMeta: StepEventMeta = { ...input.iterationMeta, stepExecutionId, attempt }
    await logger.stepStarted(node.id, { ...recordedInputs, ...replayKey }, executionMeta)
    // Fresh sink per attempt so a failed attempt's partial stream never
    // interleaves with the retry's output. The sink throttles `step_stream`
    // writes; commentary uses an independent channel so it cannot be folded
    // into final output. Usage lands as one `step_usage` event.
    const sink = createStreamSink({
      stepId: node.id,
      logger: {
        stepStream: (stepId, delta, seq) => logger.stepStream(stepId, delta, seq, executionMeta),
      },
    })
    const commentarySink = createStreamSink({
      stepId: node.id,
      logger: {
        stepStream: (stepId, delta, seq) =>
          logger.stepCommentary(stepId, delta, seq, executionMeta),
      },
    })
    ctx.emitStream = (delta) => sink.push(delta)
    ctx.emitCommentary = (delta) => commentarySink.push(delta)
    ctx.reportUsage = (usage) =>
      void logger.stepUsage(node.id, { ...usage, stepExecutionId }, executionMeta)
    const outcome = await runAttempt(
      node,
      reg.timeoutMs ?? input.workflow.settings.timeoutMs,
      signal,
      async (attemptSignal) => {
        const attemptContext: StepExecutionContext = {
          ...ctx,
          signal: attemptSignal,
          log: (level, message, payload) =>
            void logger.log(level, message, payload, node.id, executionMeta),
        }
        return OPAQUE_WORKFLOW_NODES.has(node.type)
          ? executeWorkflowEgress(
              attemptContext,
              node.type.startsWith("action.terminal.") || node.type === "action.system.terminal",
              reg.execute
            )
          : reg.execute(attemptContext)
      },
      onlyWaits(node.type) ? undefined : input.haltSignal
    )
    sink.final()
    commentarySink.final()

    if (outcome.ok) return finish(outcome.value, executionMeta)

    let err = outcome.error
    if (isLeaseLostError(err)) {
      // Another executor owns this run now; never pollute its event log or
      // trip the circuit breaker from a fenced-off process.
      throw err
    }
    if (node.type === "action.team.task.dispatch") {
      const stopped = !(err instanceof StepOutcomeUnknownError)
      try {
        const { loadTeamWorkflowNodes } =
          await import("@/lib/workflow/nodes/teams/team-runtime-port")
        const team = await loadTeamWorkflowNodes(node.type)
        if (!team.assertDispatchRetry) throw new Error("stop_unconfirmed")
        await team.assertDispatchRetry(ctx, stopped)
        if (!stopped) throw new Error("stop_unconfirmed")
      } catch (refusal) {
        err = Object.assign(new Error("stop_unconfirmed", { cause: refusal }), {
          name: "NeedsHumanError",
          retryable: false,
          needsHuman: true,
        })
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    const declared = () => mayRunAgain(reg, node, resolvedParamRecord)
    let retryable = reg.retryable !== false && isRetryableError(err)
    if (retryable && !saysRetryable(err)) {
      const again = declared()
      retryable = typeof again === "boolean" ? again : await again
    }
    if (
      reg.findOutcome &&
      !retryable &&
      !signal.aborted &&
      (leavesWorkOpen(err) || !endsRun(err))
    ) {
      const finding = await lookUpOutcome(reg.findOutcome, executionMeta)
      if (finding.state === "done") return finish(finding.result, executionMeta)
      // An attempt that would not stop may still do its work.
      if (finding.state === "not-done" && !leavesWorkOpen(err)) retryable = isRetryableError(err)
      if (finding.state === "unknown" && !leavesWorkOpen(err))
        err = new StepOutcomeUnknownError(
          `Step ${node.id} (${node.type}) failed, and what it did could not be told: ${message}`,
          { cause: err instanceof Error ? err : new Error(message) }
        )
    }
    // A step that was cut off, or that waits for a person, has not failed. The
    // rest of the run may do its work again when the step's kind allows that.
    const repeatable =
      retryable ||
      needsHuman(err) ||
      (err instanceof RunStoppedError && err.retryable !== false && (await declared()))
    const lastAttempt = attempt >= retryPolicy.attempts
    // The durable log gets the redacted, bounded detail; the thrown error
    // keeps its original message for the caller.
    const detail = describeStepError(err)
    await logger.stepFailed(
      node.id,
      { ...detail, ...errorCodeOf(err), retryable, ...(repeatable ? {} : { final: true }) },
      executionMeta
    )

    if (!retryable || lastAttempt) {
      // Terminal failure for this node — feed the breaker so a repeatedly
      // failing node eventually trips and fail-fasts on the next run.
      if (breaker) recordCircuitFailure(input.workflow.id, node.id, breaker)
      const thrown = err instanceof Error ? err : new Error(message)
      failedExecutionMeta.set(thrown, executionMeta)
      recordRepeatable(thrown, repeatable)
      throw thrown
    }

    const delay = computeBackoffMs(retryPolicy, attempt)
    await logger.stepRetrying(
      node.id,
      {
        attempt,
        maxAttempts: retryPolicy.attempts,
        delayMs: delay,
        error: detail.message,
      },
      executionMeta
    )
    await logger.log(
      "warn",
      `step ${node.id} failed (attempt ${attempt}/${retryPolicy.attempts}); retrying in ${delay}ms`,
      { error: detail.message },
      node.id,
      executionMeta
    )
    await wait(delay, signal)
  }
}

/** The executor knows the failed attempt may be made again. */
function saysRetryable(err: unknown): boolean {
  return (err as { retryable?: unknown } | undefined)?.retryable === true
}

function errorCodeOf(err: unknown): { code?: string } {
  const code = (err as { code?: unknown } | undefined)?.code
  return typeof code === "string" ? { code } : {}
}

function computeBackoffMs(policy: WorkflowRetryPolicy, attempt: number): number {
  const base = Math.max(0, policy.baseMs)
  if (policy.backoff === "fixed") return base
  // Exponential — `attempt` is 1-indexed; first retry waits `base`, next
  // `base * 2`, etc.
  const raw = base * Math.pow(2, attempt - 1)
  if (typeof policy.maxMs === "number") return Math.min(raw, policy.maxMs)
  return raw
}

/**
 * The stop is why the attempt failed. What the executor reported when it ended,
 * say an input that may have been delivered, goes with it: into the step's log
 * entry, and into the decision whether the step may run again.
 */
function stoppedWith(stop: Error, reported: unknown): Error {
  if (reported === stop || !(reported instanceof Error)) return stop
  const { retryable } = reported as { retryable?: unknown }
  return Object.assign(stop, {
    cause: reported,
    ...(retryable === false ? { retryable: false } : {}),
  })
}

type AttemptOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

/**
 * Run one attempt to its actual end.
 *
 * `halt`, when given, is what may interrupt the attempt once `outer` aborts
 * because the run is about to wait for a person.
 *
 * A deadline or a stopped run only asks the executor to stop. What the attempt
 * did is decided by how it ends, so this waits a moment for that: an executor
 * that finished its work after being asked has succeeded, and one that does
 * not end in time leaves an unknown outcome. A lost lease is not waited for;
 * the run's next owner is already driving it.
 */
async function runAttempt<T>(
  node: WorkflowNode,
  timeoutMs: number,
  outer: AbortSignal,
  execute: (signal: AbortSignal) => Promise<T>,
  halt?: AbortSignal
): Promise<AttemptOutcome<T>> {
  const stopReason = (reason: unknown): Error =>
    isLeaseLostError(reason) ? reason : new RunStoppedError()
  if (outer.aborted) return { ok: false, error: stopReason(outer.reason) }

  const ac = new AbortController()
  const execution: Promise<AttemptOutcome<T>> = Promise.resolve()
    .then(() => execute(ac.signal))
    .then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    )
  let toldToStop!: (reason: Error) => void
  const interruption = new Promise<Error>((resolve) => (toldToStop = resolve))
  const interrupt = (reason: Error) => {
    ac.abort(reason)
    toldToStop(reason)
  }
  const onAbort = () => {
    if (halt && !halt.aborted && needsHuman(outer.reason)) return
    interrupt(stopReason(halt?.aborted ? halt.reason : outer.reason))
  }
  outer.addEventListener("abort", onAbort, { once: true })
  halt?.addEventListener("abort", onAbort, { once: true })
  const cancelDeadline =
    timeoutMs > 0
      ? setDeadlineTimer(Date.now() + timeoutMs, () =>
          interrupt(
            Object.assign(new Error(`Step exceeded timeout (${timeoutMs}ms)`), {
              name: "TimeoutError",
            })
          )
        )
      : undefined

  let graceTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const ended = await Promise.race([execution, interruption])
    if (!(ended instanceof Error)) return ended
    if (isLeaseLostError(ended)) return { ok: false, error: ended }
    const graceMs = stopConfirmGraceMs
    const late = await Promise.race([
      execution,
      new Promise<undefined>((resolve) => {
        graceTimer = setTimeout(() => resolve(undefined), graceMs)
      }),
    ])
    if (late?.ok) return late
    return {
      ok: false,
      error: late
        ? stoppedWith(ended, late.error)
        : new StepOutcomeUnknownError(
            `Step ${node.id} (${node.type}) did not stop within ${graceMs}ms of being told to, ` +
              `so its outcome is unknown and it was not retried: ${ended.message}`,
            { cause: ended }
          ),
    }
  } finally {
    if (graceTimer) clearTimeout(graceTimer)
    cancelDeadline?.()
    outer.removeEventListener("abort", onAbort)
    halt?.removeEventListener("abort", onAbort)
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new RunStoppedError())
    const cancelTimer = setDeadlineTimer(Date.now() + ms, () => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    })
    const onAbort = () => {
      cancelTimer()
      reject(new RunStoppedError())
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
