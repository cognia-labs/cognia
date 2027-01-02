/**
 * flow.loop — container sub-canvas execution (Dify-style).
 *
 * The container node owns a body subgraph: every step whose nearest loop it
 * is (`definition/graph-scope.ts`; visual groups are transparent). Per iteration the body runs under the SAME
 * ready-set semantics as the top-level orchestrator (deps, branch-decision
 * skips, error propagation), with three additions:
 *
 *   • `$item` / `$loop` idents are injected into the expression scope and
 *     reset every iteration (consensus: explicit reset);
 *   • `staticData` is ONE shared object that accumulates across iterations
 *     (consensus: enables reduce/accumulator patterns) — `flow.set` children
 *     write into it;
 *   • the explicit `output` expression is evaluated at the END of each
 *     iteration and pushed into the container's `items[]` (consensus: leaf
 *     nodes only signal completion, never produce the loop output).
 *
 * `flow.break` stops the INNERMOST loop (no new iterations start; in-flight
 * parallel iterations drain); `flow.continue` ends its own iteration only —
 * that iteration contributes no item. Both are validated at definition time
 * to live inside a loop body.
 *
 * Concurrency: `iterationConcurrency` (forEach/times; default 1) is capped
 * by the process-wide gate (`run-concurrency-gate.ts`, default 16): every
 * child step that does work holds a gate slot while executing, so nested
 * parallel loops cannot multiply unbounded. A step that only waits (for its own
 * body, another run, an event or a person) holds none: the work it waits for
 * may need the slot. `while` mode is always sequential (the
 * condition depends on the previous round).
 *
 * Idempotency / resume: the container memoizes under its own node id like
 * any step; child steps memoize under `iterationCacheKey(loopId, i, child)`
 * and stamp `loopId`/`iterationIndex` into their event payloads so
 * `IdempotencyCache.hydrate` reconstructs per-iteration progress after a
 * crash. An item the loop's policy settled as failed is recorded too, and a
 * resume keeps that outcome instead of running the item again.
 */

import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
  WorkflowRetryPolicy,
  WorkflowRunLineage,
  WorkflowRunOrigin,
  WorkflowRunSecurityContext,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowHookRun } from "@cognia/plugin-contract/types/plugin/plugin-hooks"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import type { LoopItemError, LoopNodeParams } from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowExecutionBinding } from "@cognia/plugin-contract/types/workflow/deployment"
import { resolveDeep, resolveExpression } from "./expression"
import { failedItemKey, IdempotencyCache, iterationCacheKey, type StepRouting } from "./idempotency"
import type { RunLogger, StepEventMeta } from "./event-log"
import type { SecretResolver } from "./secret-resolver"
import { nanoid } from "nanoid"
import {
  recordCompletion,
  resultWithoutRunning,
  runStep,
  stepExecutionMetaOf,
  stoppedWithRun,
  type StepExecution,
} from "./step-executor"
import { applyNodeRiskGate } from "./risk-gate"
import { getGlobalRunGate } from "./run-concurrency-gate"
import { createEdgeFlow } from "./edge-flow"
import { outdatedObservations } from "./observations"
import { isJoinCancel, JoinCancelError } from "./branch-scope"
import { createFirstArrivalJoins } from "./first-arrival-joins"
import { createJoinWaits, joinTimeoutMs, JoinTimeoutError } from "./join-wait"
import { describeStepError, recordStepInputs } from "./step-event-payload"
import { createGraphScope } from "@/lib/workflow/definition/graph-scope"
import { handleNodeFailure, isErrorEdge } from "./node-failure"
import {
  endsRun,
  graverFailure,
  isRepeatableFailure,
  RunStoppedError,
  StepOutcomeUnknownError,
  StepRecordError,
} from "./run-stop"
import { createWorkflowGraphIndex, type WorkflowGraphIndex } from "./topo-sort"
import { defaultLoopRounds, MAX_LOOP_ROUNDS } from "@/lib/workflow/nodes/shared/loop-limits"

/** Body steps that wait for something else instead of working. */
const WAITING_KINDS: ReadonlySet<string> = new Set([
  "flow.loop",
  "flow.subworkflow",
  "flow.wait",
  "action.approval.request",
  "action.humanInput.request",
])

export interface RunLoopContainerInput {
  workflow: VisualWorkflow
  /** The `flow.loop` container node. */
  node: WorkflowNode
  trigger: TriggerEvent
  /** Upstream outputs visible to the container (and to its body). */
  upstream: Record<string, unknown>
  /** What reached the container over its own connections; its first steps receive it. */
  inputs: Record<string, unknown>
  /**
   * Global `$nodes['id']` scope — every node completed before this container
   * was scheduled. Body steps also see what their own iteration has completed
   * so far, so non-adjacent reads work inside loops too.
   */
  nodesOutputs?: Record<string, unknown>
  runId: string
  signal: AbortSignal
  /** See `RunStepInput.haltSignal`. */
  haltSignal?: AbortSignal
  cache: IdempotencyCache
  retryPolicy: WorkflowRetryPolicy
  secretResolver: SecretResolver
  logger: RunLogger
  honorPinData?: boolean
  traceId?: string
  lineage?: WorkflowRunLineage
  securityContext?: WorkflowRunSecurityContext
  /** Owning workspace, threaded to every body step. */
  projectId?: string
  executionBinding?: WorkflowExecutionBinding
  /** Where the run works, and whether somebody is there to answer its body's steps. */
  origin?: WorkflowRunOrigin
  triggeredBy?: WorkflowTriggeredFrom
  /**
   * Approval nodes approved in the scope enclosing this container (the run,
   * plus outer iterations). Each iteration adds its own approvals on top.
   */
  approvedApprovalIds: ReadonlySet<string>
  /** Which run, attempt and enclosing rounds the body's node hooks report. */
  hookRun: Omit<WorkflowHookRun, "source" | "outcome">
  /** A dropped step may have done work that the run must not do again. */
  onUnrepeatable?: () => void
}

/**
 * Why the loop ran no more rounds: it was done, its limit cut it short, a
 * `flow.break` left it, or a failed item did (`onItemError: "break"`).
 */
export type LoopEnd = "completed" | "max-iterations" | "break" | "item-error"

export interface LoopContainerExecution {
  output: {
    items: unknown[]
    count: number
    endedBy: LoopEnd
    /** Rounds the source or `times` asked for; absent for `while`, where nobody knows. */
    total?: number
    staticData: Record<string, unknown>
    /** Present when a non-failing item-error policy collected failures. */
    errors?: LoopItemError[]
  }
  /** Set when the loop was not run: how the recorded or pinned result left it. */
  decision?: string | string[]
  route?: "error" | "halt"
  fromCache: boolean
}

interface IterationResult {
  /** Item produced by the output mapping; `skipped` for continue'd rounds. */
  item: unknown
  contributed: boolean
  brokeLoop: boolean
  /** Set when `onItemError: "break"` absorbed this iteration's error. */
  brokeByPolicy?: boolean
}

export async function runLoopContainer(
  input: RunLoopContainerInput
): Promise<LoopContainerExecution> {
  const { workflow, node, logger, cache, signal } = input
  const loopId = node.id

  const settled = await resultWithoutRunning({ ...input, cacheKey: loopId })
  if (settled) return settled as LoopContainerExecution
  if (signal.aborted) throw new RunStoppedError()

  const children = [...createGraphScope(workflow.nodes).bodyOf(loopId)]
  const childIds = new Set(children.map((n) => n.id))
  const bodyGraph = createWorkflowGraphIndex({
    nodes: children,
    edges: workflow.edges.filter((e) => childIds.has(e.source) && childIds.has(e.target)),
  })

  // Resolve the container's own params (source/times/while are expressions).
  // `while` re-evaluates its condition per round, so it is resolved lazily.
  const rawParams = (node.data.params ?? {}) as Partial<LoopNodeParams>
  // Shared accumulator — seeded from the workflow's authored staticData and
  // mutated by flow.set children across iterations.
  const staticData: Record<string, unknown> = { ...(workflow.staticData ?? {}) }
  const scopeBase = {
    upstream: input.upstream,
    trigger: input.trigger,
    staticData,
    params: rawParams as Record<string, unknown>,
    variables: workflow.variables ?? {},
    ...(input.nodesOutputs ? { nodes: input.nodesOutputs } : {}),
  }

  const mode = rawParams.mode ?? "forEach"
  const iterationConcurrency = Math.max(
    1,
    Math.floor(
      typeof rawParams.iterationConcurrency === "number" ? rawParams.iterationConcurrency : 1
    )
  )
  const maxIterations = Math.min(
    MAX_LOOP_ROUNDS,
    typeof rawParams.maxIterations === "number" && rawParams.maxIterations > 0
      ? Math.floor(rawParams.maxIterations)
      : defaultLoopRounds(mode)
  )
  // while only: "post" = do-while (body runs before the first check).
  const conditionTiming = mode === "while" ? (rawParams.conditionTiming ?? "pre") : "pre"
  // forEach only: sequential batches of N; 0 = single implicit batch.
  const batchSize =
    mode === "forEach" && typeof rawParams.batchSize === "number" && rawParams.batchSize > 0
      ? Math.floor(rawParams.batchSize)
      : 0
  // Container-level backstop for errors the child's own handling didn't absorb.
  const onItemError = rawParams.onItemError ?? "fail"
  const errorsByIndex = new Map<number, LoopItemError>()
  /** An item failed for the whole run: no other item starts anything more. */
  let runEnds = false
  /** A failed item stops the loop from the moment it fails, not once that is recorded. */
  const brokenByItem = () => onItemError === "break" && errorsByIndex.size > 0

  // The container's own execution instance; its effective settings are what
  // the inspector shows as this step's inputs.
  const containerExecution: StepEventMeta = { stepExecutionId: `wf-step_${nanoid()}`, attempt: 1 }
  await logger.stepStarted(
    loopId,
    recordStepInputs({
      mode,
      iterationConcurrency,
      maxIterations,
      ...(mode === "while" ? { conditionTiming } : {}),
      ...(mode === "forEach" ? { batchSize } : {}),
      onItemError,
    }),
    containerExecution
  )

  /** Batch coordinates injected into `$loop` (single implicit batch unless batching). */
  interface BatchMeta {
    batchIndex: number
    batchCount: number
  }

  /** Run one iteration's body subgraph and evaluate the output mapping. */
  const runIteration = async (
    index: number,
    item: unknown,
    total: number | null,
    batch: BatchMeta = { batchIndex: 0, batchCount: 1 },
    settledFailure?: LoopItemError
  ): Promise<IterationResult> => {
    const loopMeta = {
      index,
      isFirst: index === 0,
      isLast: total !== null ? index === total - 1 : false,
      total,
      batchIndex: batch.batchIndex,
      batchCount: batch.batchCount,
      ...(batchSize > 0 ? { batchSize } : {}),
    }
    const extraUpstream: Record<string, unknown> = { $loop: loopMeta }
    if (item !== undefined) extraUpstream.$item = item

    const sub = await runSubgraph({
      ...input,
      loopId,
      iterationIndex: index,
      children,
      bodyGraph,
      extraUpstream,
      staticData,
      itemPolicy: onItemError !== "fail",
      replayOnly: settledFailure !== undefined,
      runEnds: () => runEnds,
    })
    if (settledFailure) throw new Error(settledFailure.error)

    if (sub.signal === "continue") {
      return { item: undefined, contributed: false, brokeLoop: false }
    }
    if (sub.signal === "break") {
      // A broken iteration aborted mid-body — its partial mapping is
      // excluded from items[] (it still counts as an entered iteration).
      return { item: undefined, contributed: false, brokeLoop: true }
    }

    // Output mapping: evaluate against the iteration's full scope — body
    // outputs as $node[childId], plus $item / $loop / $static.
    let produced: unknown = index
    if (typeof rawParams.output === "string" && rawParams.output.trim() !== "") {
      produced = resolveExpression(rawParams.output, {
        ...scopeBase,
        upstream: { ...input.upstream, ...sub.outputs, ...extraUpstream },
        nodes: { ...input.nodesOutputs, ...sub.outputs },
      })
    }
    return { item: produced, contributed: true, brokeLoop: false }
  }

  /**
   * Policy guard around `runIteration`: under `onItemError: "fail"` errors
   * propagate exactly as before; under skip/break the failure is recorded in
   * `errorsByIndex` and the iteration RESOLVES with flags, so the sequential
   * and parallel schedulers keep their existing count/drain machinery.
   * Only errors that the child's own error handling re-threw reach here.
   *
   * The settled failure is recorded durably before the loop moves on. A resume
   * replays what the item had completed (the steps below may have written to
   * the accumulator) and keeps the failure.
   */
  const runIterationGuarded = async (
    index: number,
    item: unknown,
    total: number | null,
    batch?: { batchIndex: number; batchCount: number }
  ): Promise<IterationResult> => {
    const itemKey = failedItemKey(loopId, index)
    const recorded = cache.get(itemKey) as LoopItemError | undefined
    try {
      return await runIteration(index, item, total, batch, recorded)
    } catch (err) {
      // An abort and a failure of the run are never the item's: no policy of
      // the loop may absorb them.
      if (endsRun(err)) runEnds = true
      if (onItemError === "fail" || signal.aborted || runEnds) throw err
      const failure = recorded ?? {
        index,
        ...(item !== undefined ? { item } : {}),
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof Error && err.name !== "Error" ? { errorType: err.name } : {}),
      }
      errorsByIndex.set(index, failure)
      if (!recorded) {
        cache.set(itemKey, failure)
        await recordCompletion(node, () =>
          logger.loopItemFailed(loopId, failure, cache.keyFor(itemKey))
        )
      }
      return {
        item: onItemError === "continue-with-null" ? null : undefined,
        contributed: onItemError === "continue-with-null",
        brokeLoop: false,
        brokeByPolicy: onItemError === "break",
      }
    }
  }

  const items: unknown[] = []
  let count = 0
  let endedBy: LoopEnd = "completed"
  let asked: number | undefined
  const leftBy = (round: IterationResult): LoopEnd | undefined =>
    round.brokeLoop ? "break" : round.brokeByPolicy ? "item-error" : undefined

  if (mode === "while") {
    // Sequential by definition — each round's condition depends on the last.
    // "pre" checks before the body (classic while); "post" checks after it
    // (do-while: at least one round). Both continue while truthy, so the
    // author never inverts the predicate when switching timing.
    const checkCondition = () =>
      isLoopTruthy(resolveExpression(rawParams.whileExpression ?? "", scopeBase))
    for (let i = 0; ; i++) {
      if (signal.aborted) throw new RunStoppedError()
      if ((conditionTiming === "pre" || i > 0) && !checkCondition()) break
      if (i >= maxIterations) {
        endedBy = "max-iterations"
        break
      }
      const r = await runIterationGuarded(i, undefined, null)
      count += 1
      if (r.contributed) items.push(r.item)
      const left = leftBy(r)
      if (left) {
        endedBy = left
        break
      }
    }
  } else {
    // forEach / times — bounded collection known up front.
    let source: unknown[] = []
    if (mode === "forEach") {
      const resolved = resolveDeep(rawParams.source ?? "", scopeBase)
      if (!Array.isArray(resolved)) {
        throw nonRetryable(
          `flow.loop: forEach source did not resolve to an array (got ${typeOf(resolved)})`
        )
      }
      source = resolved
      asked = source.length
    } else {
      const resolved = resolveDeep(rawParams.times ?? 0, scopeBase)
      const n = typeof resolved === "number" ? resolved : Number(resolved)
      if (!Number.isFinite(n) || n < 0) {
        throw nonRetryable(`flow.loop: times did not resolve to a non-negative number`)
      }
      asked = Math.floor(n)
      source = Array.from({ length: Math.min(Math.floor(n), maxIterations) }, (_, i) => i)
    }
    if (source.length > maxIterations) source = source.slice(0, maxIterations)
    if (asked > maxIterations) endedBy = "max-iterations"
    const total = source.length

    /**
     * Run iterations `[start, end)` — one batch (or the whole source when
     * batching is off). `iterationConcurrency` bounds in-window parallelism;
     * `items[]` stays source-ordered via GLOBAL index assignment, so batching
     * never changes output ordering or iteration cache keys.
     */
    const runWindow = async (
      start: number,
      end: number,
      batch: BatchMeta
    ): Promise<{ broke: boolean }> => {
      if (iterationConcurrency <= 1) {
        for (let i = start; i < end; i++) {
          if (signal.aborted) throw new RunStoppedError()
          const r = await runIterationGuarded(
            i,
            mode === "forEach" ? source[i] : undefined,
            total,
            batch
          )
          count += 1
          if (r.contributed) items[i] = r.item
          const left = leftBy(r)
          if (left) {
            endedBy = left
            return { broke: true }
          }
        }
        return { broke: false }
      }
      // Parallel window: keep launching until break/abort; in-flight
      // iterations drain before the window reports back.
      let next = start
      let broke = false
      let failure: unknown
      const inflight = new Map<number, Promise<void>>()
      const launch = (i: number) => {
        const p = runIterationGuarded(i, mode === "forEach" ? source[i] : undefined, total, batch)
          .then((r) => {
            count += 1
            if (r.contributed) items[i] = r.item
            const left = leftBy(r)
            if (!left) return
            // Whatever order the rounds end in, a failed item is what to report.
            if (!broke || left === "item-error") endedBy = left
            broke = true
          })
          .catch((err) => {
            failure = graverFailure(failure, err)
          })
          .finally(() => {
            inflight.delete(i)
          })
        inflight.set(i, p)
      }
      while ((next < end && !broke && !failure) || inflight.size > 0) {
        if (signal.aborted && inflight.size === 0) break
        while (
          next < end &&
          !broke &&
          !brokenByItem() &&
          !failure &&
          !signal.aborted &&
          inflight.size < iterationConcurrency
        ) {
          launch(next++)
        }
        if (inflight.size === 0) break
        await Promise.race(inflight.values())
      }
      if (failure) throw failure
      if (signal.aborted) throw new RunStoppedError()
      return { broke }
    }

    const batchCount = batchSize > 0 ? Math.ceil(total / batchSize) : 1
    for (let b = 0; b < batchCount; b++) {
      const start = batchSize > 0 ? b * batchSize : 0
      const end = batchSize > 0 ? Math.min(total, start + batchSize) : total
      const { broke } = await runWindow(start, end, { batchIndex: b, batchCount })
      if (broke) break
      if (signal.aborted) throw new RunStoppedError()
    }
  }

  // Sparse-slot cleanup: continue'd / post-break indices never got a value.
  const compact = items.filter((_, i) => i in items)

  // Deterministic source-order regardless of parallel completion order.
  const errors = [...errorsByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e)
  const output: LoopContainerExecution["output"] = {
    items: compact,
    count,
    endedBy,
    ...(asked !== undefined ? { total: asked } : {}),
    staticData: { ...staticData },
    ...(errors.length > 0 ? { errors } : {}),
  }
  if (endedBy === "max-iterations") {
    await logger.log(
      "warn",
      `Loop ${loopId} stopped at its limit of ${maxIterations} rounds`,
      { limit: maxIterations, ...(asked !== undefined ? { total: asked } : {}) },
      loopId,
      containerExecution
    )
  }
  cache.set(loopId, output)
  // A nested container runs under its outer iteration's prefix; record the
  // full key so a resume finds this completion instead of re-running the loop.
  const containerKey = cache.keyFor(loopId)
  await recordCompletion(node, () =>
    logger.stepCompleted(
      loopId,
      output,
      containerExecution,
      containerKey !== loopId ? { cacheKey: containerKey } : undefined
    )
  )
  return { output, fromCache: false }
}

// ─────────────────────────────────────────────────────────────────────────────
// Body subgraph runner — ready-set scheduling over the container's children.
// ─────────────────────────────────────────────────────────────────────────────

interface RunSubgraphInput extends RunLoopContainerInput {
  loopId: string
  iterationIndex: number
  children: WorkflowNode[]
  /** The children and the edges between them. */
  bodyGraph: WorkflowGraphIndex
  /** `$item` / `$loop` idents for this iteration. */
  extraUpstream: Record<string, unknown>
  /** Shared accumulator (mutated in place by flow.set children). */
  staticData: Record<string, unknown>
  /** The loop's author chose what a failed item does; see `handleNodeFailure`. */
  itemPolicy: boolean
  /** Replay what the round completed before it failed, and start nothing new. */
  replayOnly: boolean
  /** Whether another round failed for the whole run, so that nothing new may start. */
  runEnds: () => boolean
}

interface SubgraphResult {
  signal: "completed" | "break" | "continue"
  /** Child outputs keyed by node id (for the container's output mapping). */
  outputs: Record<string, unknown>
}

async function runSubgraph(input: RunSubgraphInput): Promise<SubgraphResult> {
  const { children, bodyGraph, loopId, iterationIndex } = input
  const gate = getGlobalRunGate()

  const completed = new Set<string>()
  const skipped = new Set<string>()
  const edgeFlow = createEdgeFlow(bodyGraph, skipped, (id) => {
    if (completed.has(id) || skipped.has(id)) return false
    skipped.add(id)
    return true
  })
  const outputs: Record<string, unknown> = {}
  const inflight = new Map<string, Promise<void>>()
  const joinWaits = createJoinWaits()
  let loopSignal: "break" | "continue" | null = null
  let failure: unknown
  const fail = (err: unknown) => (failure = graverFailure(failure, err, input.itemPolicy))
  // Approvals this iteration's own body approved, on top of the enclosing
  // scope's. Never shared across iterations: each item is approved on its own.
  const approvedApprovals = new Set(input.approvedApprovalIds)
  const hooks = getPluginEventHooks()
  const roundRun: RunLoopContainerInput["hookRun"] = {
    ...input.hookRun,
    iterations: [...(input.hookRun.iterations ?? []), { loopId, index: iterationIndex }],
  }

  // A round a resumed run finishes looks again at what its remaining steps use.
  const keyOf = (id: string) => iterationCacheKey(loopId, iterationIndex, id)
  const recorded = {
    has: (id: string) => input.cache.has(keyOf(id)),
    routing: (id: string) => input.cache.routing(keyOf(id)),
  }
  // So a race join can stop the steps of one branch only.
  const controllers = new Map<string, AbortController>()
  const joins = createFirstArrivalJoins({
    nodeById: bodyGraph.nodeById,
    edges: [...bodyGraph.outgoingEdgesByNode.values()].flat(),
    edgeFlow,
    completed,
    skipped,
    drop: (id, joinId) => {
      skipped.add(id)
      controllers.get(id)?.abort(new JoinCancelError(joinId))
    },
    completionOrder: (id) => input.cache.completionOrder(keyOf(id)),
  })
  joins.restore(children.map((child) => child.id))
  const leftLoop = children.some((child) => loopSignalOf(input.cache.get(keyOf(child.id))))
  if (!input.replayOnly && !leftLoop && children.some((child) => recorded.has(child.id))) {
    const level = { steps: children, graph: bodyGraph, allNodes: input.workflow.nodes }
    for (const id of outdatedObservations(level, recorded, skipped)) input.cache.forget(keyOf(id))
  }

  /** Steps leading into `id` that have neither run nor been skipped yet. */
  const awaited = (id: string): string[] => [
    ...new Set(
      edgeFlow
        .incoming(id)
        .map((e) => e.source)
        .filter((source) => !completed.has(source) && !skipped.has(source))
    ),
  ]
  const isReady = (id: string): boolean => {
    if (completed.has(id) || skipped.has(id) || inflight.has(id)) return false
    if (failure || loopSignal || input.signal.aborted || input.runEnds()) return false
    if (
      input.replayOnly &&
      !input.cache.has(iterationCacheKey(loopId, iterationIndex, id)) &&
      !bodyGraph.nodeById.get(id)?.data.disabled
    )
      return false
    if (joins.takesFirst(id) && joins.arrivedAt(id) !== undefined) return true
    return joinWaits.expired(id) || awaited(id).length === 0
  }
  const startJoinWaits = (): void => {
    for (const child of children) {
      const timeoutMs = joinTimeoutMs(child)
      if (!timeoutMs || completed.has(child.id) || skipped.has(child.id)) continue
      if (joins.takesFirst(child.id) || joins.arrivedAt(child.id) === undefined) continue
      joinWaits.start(child.id, timeoutMs)
    }
  }

  // The orchestrator reports the steps it schedules itself; these are the same
  // events for the steps of this round.
  const reportStart = (child: WorkflowNode, replayed: boolean): void =>
    hooks.dispatchWorkflowNodeStart(input.workflow.id, child.id, child.type, {
      ...roundRun,
      source: replayed ? "replay" : "native",
    })
  const reportComplete = (
    child: WorkflowNode,
    result: { output: unknown; fromCache: boolean }
  ): void =>
    hooks.dispatchWorkflowNodeComplete(input.workflow.id, child.id, child.type, result.output, {
      ...roundRun,
      source: result.fromCache ? "replay" : "native",
    })
  const reportError = (child: WorkflowNode, err: unknown): void =>
    hooks.dispatchWorkflowNodeError(
      input.workflow.id,
      child.id,
      err instanceof Error ? err : new Error(String(err)),
      { ...roundRun, source: "native" }
    )

  const runChild = async (child: WorkflowNode): Promise<void> => {
    if (child.data.disabled) {
      skipped.add(child.id)
      edgeFlow.leave([child.id])
      return
    }
    const incoming = edgeFlow.incoming(child.id)
    const inputs: Record<string, unknown> =
      incoming.length === 0
        ? input.inputs
        : Object.fromEntries(
            incoming
              .filter((e) => edgeFlow.isLive(e) && e.source in outputs)
              .map((e) => [e.source, outputs[e.source]])
          )
    // Children can also reference the container's own upstream nodes.
    const upstreamMap = { ...input.upstream, ...inputs }
    const nested = child.type === "flow.loop"
    // A nested container's keys carry the outer iteration, so its own key and
    // event provenance stay unique per round.
    const nestedCache = nested
      ? new PrefixedCache(input.cache, `${loopId}#${iterationIndex}#`)
      : undefined
    const memoKey = iterationCacheKey(loopId, iterationIndex, child.id)
    const replayed = input.cache.has(memoKey)
    const controller = new AbortController()
    const { signal } = controller
    const onStop = () => controller.abort(input.signal.reason)
    if (input.signal.aborted) onStop()
    else input.signal.addEventListener("abort", onStop, { once: true })
    controllers.set(child.id, controller)
    let release: (() => void) | undefined
    reportStart(child, replayed)
    try {
      const missing = awaited(child.id)
      if (joinWaits.expired(child.id) && missing.length > 0) {
        const error = new JoinTimeoutError(child.id, joinTimeoutMs(child), missing)
        await input.logger.stepFailed(
          child.id,
          { ...describeStepError(error), retryable: false },
          { loopId, iterationIndex }
        )
        throw error
      }
      // The orchestrator's pre-step risk gate covers only the nodes it
      // schedules itself, so the body applies it per iteration. A step that
      // already completed (resume) is not asked again.
      if (!replayed) {
        await applyNodeRiskGate({
          workflow: input.workflow,
          node: child,
          runId: input.runId,
          ...(input.origin ? { attended: input.origin.attended } : {}),
          ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
          approvedApprovalIds: approvedApprovals,
          stepKey: input.cache.keyFor(memoKey),
          signal,
        })
      }
      if (!WAITING_KINDS.has(child.type)) release = await gate.acquire(signal)
      const result: StepExecution = nestedCache
        ? await runLoopContainer({
            ...input,
            signal,
            node: child,
            upstream: { ...input.upstream, ...outputs, ...input.extraUpstream },
            inputs,
            nodesOutputs: { ...input.nodesOutputs, ...outputs },
            cache: nestedCache,
            approvedApprovalIds: approvedApprovals,
            hookRun: roundRun,
          })
        : await runStep({
            workflow: input.workflow,
            node: child,
            trigger: input.trigger,
            upstream: upstreamMap,
            inputs,
            nodesOutputs: { ...input.nodesOutputs, ...outputs },
            runId: input.runId,
            signal,
            ...(input.haltSignal ? { haltSignal: input.haltSignal } : {}),
            cache: input.cache,
            retryPolicy: input.retryPolicy,
            secretResolver: input.secretResolver,
            logger: input.logger,
            honorPinData: input.honorPinData,
            ...(input.traceId ? { traceId: input.traceId } : {}),
            ...(input.lineage ? { lineage: input.lineage } : {}),
            ...(input.securityContext ? { securityContext: input.securityContext } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            ...(input.origin ? { origin: input.origin } : {}),
            ...(input.executionBinding ? { executionBinding: input.executionBinding } : {}),
            extraUpstream: input.extraUpstream,
            staticData: input.staticData,
            cacheKey: memoKey,
            iterationMeta: { loopId, iterationIndex },
          })
      if (result.route !== "halt") outputs[child.id] = result.output
      completed.add(child.id)
      // A race may have dropped the step just as it finished.
      skipped.delete(child.id)
      reportComplete(child, result)
      if (child.type === "action.approval.request" && isApproved(result.decision)) {
        approvedApprovals.add(child.id)
      }
      // Same routing as the top level: a replayed handled failure routes as it
      // did when it happened.
      edgeFlow.complete(child, result)
      joins.decide(child.id)
      if (result.route !== undefined) return

      // Accumulator semantics — flow.set children write into the shared
      // staticData so later iterations (and the while condition) see it.
      if (child.type === "flow.set") {
        const out = result.output as { variable?: string; value?: unknown } | undefined
        if (out && typeof out.variable === "string" && out.variable.trim()) {
          input.staticData[out.variable] = out.value
        }
      }

      // Loop jump sentinels.
      loopSignal = loopSignalOf(result.output) ?? loopSignal
    } catch (err) {
      // The loser of a race has not failed, and nobody waits for what it did,
      // unless it did its work and the log does not say so.
      if ((isJoinCancel(signal.reason) || isJoinCancel(err)) && !(err instanceof StepRecordError)) {
        if (!isRepeatableFailure(err)) input.onUnrepeatable?.()
        skipped.add(child.id)
        return
      }
      // A failure of the run waits for a person or stops everything: no
      // fallback may turn it into an item result.
      if (endsRun(err)) {
        if (err instanceof StepOutcomeUnknownError) reportError(child, err)
        fail(err)
        return
      }
      reportError(child, err)
      // The run was stopped, and this step with it: not a failure its error
      // handling may turn into a result.
      const handled = stoppedWithRun(err, { signal, haltSignal: input.haltSignal })
        ? null
        : handleNodeFailure(child, err, {
            errorPolicy: input.workflow.settings.errorPolicy,
            hasErrorEdge: edgeFlow.outgoing(child.id).some(isErrorEdge),
            itemPolicy: input.itemPolicy,
          })
      if (!handled) {
        fail(err)
        return
      }
      // Persisted WITH its route, so a resume replays the failure as it was
      // handled, and before the round goes on from it: the log tells a resume
      // which branch reached a race first.
      const { output, routing } = handled
      try {
        await recordCompletion(child, () =>
          input.logger.stepCompleted(
            child.id,
            output,
            { ...stepExecutionMetaOf(err), loopId, iterationIndex },
            { ...routing, cacheKey: input.cache.keyFor(memoKey) }
          )
        )
      } catch (unrecorded) {
        fail(unrecorded)
        return
      }
      if (routing.route !== "halt") outputs[child.id] = output
      completed.add(child.id)
      skipped.delete(child.id)
      edgeFlow.complete(child, routing)
      input.cache.set(memoKey, output, routing)
      joins.decide(child.id)
    } finally {
      release?.()
      input.signal.removeEventListener("abort", onStop)
      controllers.delete(child.id)
    }
  }

  const order = children.map((n) => n.id)
  while (completed.size + skipped.size < children.length) {
    if (failure || loopSignal) break
    if (input.signal.aborted && inflight.size === 0) break

    startJoinWaits()
    for (const id of order) {
      if (!isReady(id)) continue
      const child = children.find((n) => n.id === id)!
      const p = runChild(child).finally(() => inflight.delete(id))
      inflight.set(id, p)
    }
    // Every scheduled child lands in `inflight` (runChild is async), so an
    // empty in-flight set here means zero progress is possible — e.g. a
    // dependency cycle inside the body. Exit instead of spinning.
    if (inflight.size === 0) break
    await Promise.race([...inflight.values(), joinWaits.nextExpiry()])
  }
  joinWaits.dispose()
  if (inflight.size > 0) await Promise.allSettled(inflight.values())

  if (failure) throw failure
  if (input.signal.aborted || input.runEnds()) throw new RunStoppedError()

  return { signal: loopSignal ?? "completed", outputs }
}

function isApproved(decision: string | string[] | undefined): boolean {
  return Array.isArray(decision) ? decision.includes("approved") : decision === "approved"
}

/**
 * Cache view that namespaces every key — used for NESTED containers so the
 * inner loop's container key (`inner`) becomes unique per outer iteration
 * (`outer#0#inner`). Child steps already namespace via `iterationCacheKey`.
 */
class PrefixedCache extends IdempotencyCache {
  constructor(
    private readonly inner: IdempotencyCache,
    private readonly prefix: string
  ) {
    super()
  }
  override has(key: string): boolean {
    return this.inner.has(this.prefix + key)
  }
  override get(key: string): unknown {
    return this.inner.get(this.prefix + key)
  }
  override set(key: string, output: unknown, routing?: StepRouting): void {
    this.inner.set(this.prefix + key, output, routing)
  }
  override interruptedExecution(key: string): string | undefined {
    return this.inner.interruptedExecution(this.prefix + key)
  }
  override failedForGood(key: string): ReturnType<IdempotencyCache["failedForGood"]> {
    return this.inner.failedForGood(this.prefix + key)
  }
  override forget(key: string): void {
    this.inner.forget(this.prefix + key)
  }
  override routing(key: string): StepRouting | undefined {
    return this.inner.routing(this.prefix + key)
  }
  override completionOrder(key: string): number | undefined {
    return this.inner.completionOrder(this.prefix + key)
  }
  override keyFor(key: string): string {
    return this.inner.keyFor(this.prefix + key)
  }
}

/** The way a `flow.break` / `flow.continue` step ends its round. */
function loopSignalOf(output: unknown): "break" | "continue" | undefined {
  const signal = (output as { __loopSignal?: string } | null | undefined)?.__loopSignal
  return signal === "break" || signal === "continue" ? signal : undefined
}

function isLoopTruthy(v: unknown): boolean {
  if (typeof v === "string") {
    const s = v.trim().toLowerCase()
    return s !== "" && s !== "false" && s !== "0"
  }
  return Boolean(v)
}

function typeOf(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

function nonRetryable(message: string): Error {
  const err = new Error(message) as Error & { retryable?: boolean }
  err.retryable = false
  return err
}
