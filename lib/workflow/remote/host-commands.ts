/**
 * Host-side RPC handlers for workflow runs and publications initiated by a
 * paired mobile or web client.
 *
 * Exposes four operations called by `lib/companion/desktop-write-source.ts`:
 *
 * - {@link startWorkflowPreviewRun} — Runs a draft preview of the host's saved
 *   workflow for editor actions ("Run", "Run from here", and "Run only this node"),
 *   honoring pinned node data, `startStepId`, and upstream ancestor selection.
 *   Resolves with the `runId` as soon as the run record is persisted.
 * - {@link triggerPublishedWorkflowRun} — Starts a formal run of a published
 *   workflow deployment through the standard admission path. Explicitly rejects
 *   undeployed workflows instead of silently dropping the trigger so queued
 *   client requests receive a clear error.
 * - {@link listWorkflowRunEventsPage} — Returns a paginated slice of step events
 *   for a run. Step events remain on the host rather than syncing eagerly, so
 *   paired clients fetch them on demand here.
 * - {@link publishWorkflowDraft} — Publishes the Host's saved draft to
 *   production, when it is the definition the client has on screen.
 * - {@link updateWorkflowForClient}, {@link deleteWorkflowForClient} — Change
 *   or delete a workflow, when it still is what the client last saw.
 *
 * Rejections throw {@link WorkflowRunRejectedError} (`./run-rejection.ts`),
 * which companion RPC maps to HTTP 422 `workflow_run_rejected` so clients stop
 * retrying what cannot happen and display the reason.
 */

import { nanoid } from "nanoid"

import { getDb } from "@/lib/db/schema"
import {
  deleteWorkflow,
  getWorkflow,
  organizeWorkflows,
  updateWorkflow,
  WorkflowCleanupError,
  type WorkflowPatch,
} from "@/lib/db/workflows"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { validateWorkflow } from "@/lib/workflow/definition/validate"
import { WorkflowDeletionChangedError } from "@/lib/workflow/publish/deletion-impact"
import { isWorkflowPromotionBlockedError } from "@/lib/workflow/publish/promotion-preflight"
import { isWorkflowPublishBlockedError } from "@/lib/workflow/publish/publish-validation"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { WorkflowSaveConflictError } from "@/lib/workflow/publish/save-conflict-error"
import { WorkflowAdmissionError } from "@/lib/workflow/runtime/execution-authority"
import { runWorkflow, type RunWorkflowResult } from "@/lib/workflow/runtime/orchestrator"
import {
  dispatchPlacedWorkflowTrigger,
  type PlacedWorkflowTriggerResult,
  type WorkflowAdmissionReceipt,
} from "@/lib/workflow/runtime/placed-trigger"
import { planSingleNode, runSingleNode } from "@/lib/workflow/runtime/run-single-node"
import type { WorkflowEnvironment } from "@cognia/plugin-contract/types/workflow/deployment"
import type {
  RunStatus,
  TriggerEvent,
  VisualWorkflow,
  WorkflowInterface,
  WorkflowPublication,
  WorkflowRow,
  WorkflowRunEventRow,
  WorkflowRunRow,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"

import { workflowDefinitionDigest, workflowFieldsDigest } from "./definition"
import { assertRunnableAlone, StepInLoopError } from "@/lib/workflow/runtime/step-scope"
import {
  draftChangedRefusal,
  UpstreamUnconfirmedError,
  WorkflowRunRejectedError,
} from "./run-rejection"

export type WorkflowPreviewMode = "full" | "from-step" | "single-step"

export interface StartWorkflowPreviewRunInput {
  workflowId: string
  /**
   * `workflowDefinitionDigest` of the definition a paired client saved and
   * means to run. Left out by a caller that hands over the copy itself.
   */
  definitionDigest?: string
  mode: WorkflowPreviewMode
  /** Required for `from-step` and `single-step`. */
  stepId?: string
  /**
   * `single-step`: the earlier steps a person agreed to run for real. One that
   * would run and is not listed refuses the run (`UpstreamUnconfirmedError`).
   */
  confirmedUpstream?: readonly string[]
  /** Start inputs entered in the editor. */
  inputs?: Record<string, unknown>
  /** Pins of the editor's repro session, laid over the saved copy's own for this run. */
  pinData?: Record<string, unknown>
  /** Run steps that have pinned data for real, for a caller that shows no pins. */
  ignorePins?: true
  triggeredBy: WorkflowTriggeredFrom
}

export interface WorkflowPreviewRunDeps {
  getWorkflow: (id: string) => Promise<VisualWorkflow | undefined>
  runWorkflow: typeof runWorkflow
  runSingleNode: typeof runSingleNode
  getRun: (runId: string) => Promise<WorkflowRunRow | undefined>
  newRunId: () => string
}

const defaultPreviewDeps: WorkflowPreviewRunDeps = {
  getWorkflow,
  runWorkflow,
  runSingleNode,
  getRun: (runId) => getDb().workflowRuns.get(runId),
  newRunId: () => `run_${nanoid(12)}`,
}

/**
 * Start a draft preview of a saved workflow; resolves once its run row exists,
 * with `completion` settling when the run ends or stops to wait.
 * On the Host it reads its own saved copy. A process that owns its workflows
 * (a standalone phone) passes `getWorkflow` to preview the editor's copy.
 */
export async function startWorkflowPreviewRun(
  input: StartWorkflowPreviewRunInput,
  overrides: Partial<WorkflowPreviewRunDeps> = {}
): Promise<{ runId: string; completion: Promise<RunWorkflowResult> }> {
  const deps: WorkflowPreviewRunDeps = { ...defaultPreviewDeps, ...overrides }
  if (input.mode !== "full" && !input.stepId) {
    throw new WorkflowRunRejectedError("invalid_request", `${input.mode} needs a stepId`)
  }
  const saved = await deps.getWorkflow(input.workflowId)
  if (!saved) {
    throw new WorkflowRunRejectedError(
      "workflow_not_found",
      `Workflow ${input.workflowId} is not on this Host`
    )
  }
  if (input.definitionDigest && workflowDefinitionDigest(saved) !== input.definitionDigest) {
    throw draftChangedRefusal(saved.id)
  }
  const workflow = input.pinData
    ? { ...saved, pinData: { ...saved.pinData, ...input.pinData } }
    : saved
  const validation = validateWorkflow(workflow)
  if (!validation.ok) {
    throw new WorkflowRunRejectedError("workflow_invalid", validation.errors.join("; "))
  }
  if (input.stepId && !workflow.nodes.some((node) => node.id === input.stepId)) {
    throw new WorkflowRunRejectedError(
      "step_not_found",
      `Step ${input.stepId} is not in workflow ${workflow.id}`
    )
  }
  if (input.stepId) {
    try {
      assertRunnableAlone(workflow, input.stepId)
    } catch (error) {
      if (error instanceof StepInLoopError) {
        throw new WorkflowRunRejectedError(error.code, error.message)
      }
      throw error
    }
  }

  const plan =
    input.mode === "single-step" ? await planSingleNode(workflow, input.stepId!) : undefined
  if (plan?.runs.some((id) => !input.confirmedUpstream?.includes(id))) {
    throw new UpstreamUnconfirmedError(plan)
  }

  const runId = deps.newRunId()
  let persisted: (id: string) => void = () => {}
  const persistedRun = new Promise<string>((resolve) => {
    persisted = resolve
  })
  const run: Promise<RunWorkflowResult> =
    input.mode === "single-step"
      ? deps.runSingleNode({
          workflow,
          nodeId: input.stepId!,
          plan,
          runId,
          ...(input.inputs ? { inputs: input.inputs } : {}),
          triggeredBy: input.triggeredBy,
          onPersisted: persisted,
        })
      : deps.runWorkflow({
          workflow,
          runId,
          trigger: manualTrigger(workflow.id, input.inputs),
          ...(input.mode === "from-step" ? { startStepId: input.stepId! } : {}),
          // Editor manual runs honour pinned node data; production never does.
          honorPinData: !input.ignorePins,
          triggeredBy: input.triggeredBy,
          onPersisted: persisted,
        })

  const first = await Promise.race([
    persistedRun.then((id) => ({ kind: "persisted" as const, id })),
    run.then(
      (result) => ({ kind: "settled" as const, result }),
      (error: unknown) => ({ kind: "threw" as const, error })
    ),
  ])
  if (first.kind === "persisted") {
    // The run goes on without the caller. Its outcome is in its own row.
    void run.catch((error: unknown) => {
      console.warn(`workflow preview ${runId} ended with an error`, error)
    })
    return { runId: first.id, completion: run }
  }
  if (first.kind === "threw") {
    const message = first.error instanceof Error ? first.error.message : String(first.error)
    throw new WorkflowRunRejectedError("run_not_started", message)
  }
  // Ended before it was announced: a capacity refusal or a failure the
  // orchestrator still recorded is a run the client can open; anything that
  // left no row is a run that never started.
  if (await deps.getRun(runId)) return { runId, completion: run }
  throw new WorkflowRunRejectedError(
    "run_not_started",
    first.result.error?.message ?? `run ended ${first.result.status} before it started`
  )
}

function manualTrigger(workflowId: string, payload: unknown = {}): TriggerEvent {
  return { workflowId, kind: "trigger.manual", payload, originAt: Date.now() }
}

export type PublishedWorkflowRunAcceptance =
  | { status: "admitted"; runId: string }
  | { status: "handed_off"; dispatchId: string; targetRef: string }

export interface TriggerPublishedWorkflowRunInput {
  workflowId: string
  /** Production unless it says otherwise. */
  environment?: WorkflowEnvironment
  /** The version the caller saw. The run is refused once another one is published. */
  versionId?: string
  input?: unknown
  triggeredBy: WorkflowTriggeredFrom
}

export interface PublishedWorkflowRunDeps {
  dispatchPlaced: typeof dispatchPlacedWorkflowTrigger
  onTriggerFired: (event: TriggerEvent) => void
}

const defaultPublishedDeps: PublishedWorkflowRunDeps = {
  dispatchPlaced: dispatchPlacedWorkflowTrigger,
  onTriggerFired: (event) =>
    getPluginEventHooks().dispatchWorkflowTriggerFired(event.workflowId, event.kind, event.payload),
}

/**
 * A formal manual run of the published deployment, answered on admission.
 *
 * Placement may run it here or hand it to another Host; its admission
 * receipt says which (the run id here, the durable handoff there), so the
 * caller is answered as soon as the run is reserved rather than when it ends.
 */
export async function triggerPublishedWorkflowRun(
  input: TriggerPublishedWorkflowRunInput,
  deps: PublishedWorkflowRunDeps = defaultPublishedDeps
): Promise<PublishedWorkflowRunAcceptance> {
  const event = manualTrigger(input.workflowId, input.input ?? null)
  let admitted: (receipt: WorkflowAdmissionReceipt) => void = () => {}
  const admission = new Promise<WorkflowAdmissionReceipt>((resolve) => {
    admitted = resolve
  })
  const dispatch = deps.dispatchPlaced({
    event,
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.versionId ? { expectedVersionId: input.versionId } : {}),
    triggeredBy: input.triggeredBy,
    // Somebody pressed Run, here or on a paired device, which answers from its
    // own list of pending approvals.
    attended: true,
    onAdmitted: (receipt) => {
      deps.onTriggerFired(event)
      admitted(receipt)
    },
  })
  const settled = dispatch.then(
    (result) => ({ kind: "dispatched" as const, result }),
    (error: unknown) => ({ kind: "threw" as const, error })
  )
  const first = await Promise.race([
    settled,
    admission.then((receipt) => ({ kind: "admitted" as const, receipt })),
  ])
  if (first.kind === "admitted") {
    const { receipt } = first
    if (receipt.kind === "run") {
      void dispatch.catch((error: unknown) => {
        console.warn(`workflow manual run ${receipt.runId} ended with an error`, error)
      })
      return { status: "admitted", runId: receipt.runId }
    }
    return { status: "handed_off", dispatchId: receipt.dispatchId, targetRef: receipt.targetRef }
  }
  if (first.kind === "threw") throw rejectionOf(first.error)
  return acceptanceOf(first.result)
}

function acceptanceOf(result: PlacedWorkflowTriggerResult): PublishedWorkflowRunAcceptance {
  return result.kind === "local"
    ? { status: "admitted", runId: result.runId }
    : { status: "handed_off", dispatchId: result.dispatchId, targetRef: result.targetRef }
}

function rejectionOf(error: unknown): Error {
  if (error instanceof WorkflowAdmissionError) {
    return new WorkflowRunRejectedError(error.code, error.message)
  }
  return error instanceof Error ? error : new Error(String(error))
}

const TERMINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "cancelled"])
const DEFAULT_EVENTS_PAGE = 200
const MAX_EVENTS_PAGE = 500

export interface WorkflowRunEventsPage {
  /** The run as this Host holds it; `null` when it has no such run. */
  run: WorkflowRunRow | null
  events: WorkflowRunEventRow[]
  /** Pass back as `afterSequence` for the next page. */
  nextSequence: number
  /** The run is over and this page reached the end of its log. */
  terminal: boolean
}

/** One page of a run's step events, oldest first, after `afterSequence`. */
export async function listWorkflowRunEventsPage(input: {
  runId: unknown
  afterSequence?: unknown
  limit?: unknown
}): Promise<WorkflowRunEventsPage> {
  const { runId } = input
  if (typeof runId !== "string" || !runId.trim() || runId.length > 256) {
    throw new WorkflowRunRejectedError("invalid_request", "runId is required")
  }
  const afterSequence =
    typeof input.afterSequence === "number" && Number.isSafeInteger(input.afterSequence)
      ? Math.max(0, input.afterSequence)
      : 0
  const limit =
    typeof input.limit === "number" && Number.isSafeInteger(input.limit) && input.limit > 0
      ? Math.min(input.limit, MAX_EVENTS_PAGE)
      : DEFAULT_EVENTS_PAGE
  const db = getDb()
  const run = (await db.workflowRuns.get(runId)) ?? null
  if (!run) return { run: null, events: [], nextSequence: afterSequence, terminal: true }
  const events = await db.workflowRunEvents
    .where("[runId+sequence]")
    .between([runId, afterSequence], [runId, Number.MAX_SAFE_INTEGER], false, true)
    .limit(limit)
    .toArray()
  const last = events.at(-1)?.sequence
  return {
    run,
    events,
    nextSequence: typeof last === "number" ? last : afterSequence,
    terminal: TERMINAL.has(run.status) && events.length < limit,
  }
}

export interface PublishWorkflowDraftInput {
  id: string
  /** `workflowDefinitionDigest` of the definition the caller has on screen. */
  definitionDigest: string
  versionName?: string
  releaseNotes?: string
}

export interface PublishedWorkflowDraft {
  published: WorkflowPublication
  interface: WorkflowInterface
  /** The version is live, and this is why some of its triggers are not armed. */
  triggerError?: string
}

/**
 * Publish the saved draft to production, when it is the one the caller means.
 * The digest names the draft: a client's timestamp comes from its own clock.
 */
export async function publishWorkflowDraft({
  id,
  definitionDigest,
  versionName,
  releaseNotes,
}: PublishWorkflowDraftInput): Promise<PublishedWorkflowDraft> {
  const draft = await getWorkflow(id)
  if (!draft) {
    throw new WorkflowRunRejectedError("workflow_not_found", `Workflow ${id} is not on this Host`)
  }
  if (workflowDefinitionDigest(draft) !== definitionDigest) throw draftChangedRefusal(id)
  const at = Date.now()
  try {
    const result = await publishWorkflow(id, at, {
      versionName,
      releaseNotes,
      expectedUpdatedAt: draft.updatedAt,
    })
    const { toolName, versionId, deploymentId, deploymentRevision, triggerRegistration } = result
    return {
      published: { at, toolName, versionId, deploymentId, deploymentRevision },
      interface: result.workflowInterface,
      ...(triggerRegistration?.ok === false ? { triggerError: triggerRegistration.error } : {}),
    }
  } catch (error) {
    if (error instanceof WorkflowSaveConflictError) throw draftChangedRefusal(id)
    if (isWorkflowPublishBlockedError(error)) {
      throw new WorkflowRunRejectedError(
        "publish_blocked",
        error.problems.map((problem) => problem.message).join("; ")
      )
    }
    if (isWorkflowPromotionBlockedError(error)) {
      throw new WorkflowRunRejectedError("publish_blocked", error.report.blockingReasons.join("; "))
    }
    throw error
  }
}

/**
 * Change a workflow for a paired client that may have been away for days.
 *
 * What it changes has to be as it last saw it (`baseDigests`, compared in the
 * write's transaction), or already as it wants it: the same change again, whose
 * answer was lost. A client that predates this names nothing, and its change is
 * taken as it always was. Undefined when there is no such workflow.
 */
export async function updateWorkflowForClient({
  id,
  changes,
  baseDigests,
}: {
  id: string
  changes: WorkflowPatch
  baseDigests?: readonly string[]
}): Promise<WorkflowRow | undefined> {
  const fields = Object.keys(changes)
  const checkStored = (stored: VisualWorkflow): void => {
    if (!baseDigests) return
    const current = workflowFieldsDigest(stored, fields)
    if (
      !baseDigests.includes(current) &&
      !baseDigests.includes(workflowDefinitionDigest(stored)) &&
      current !== workflowFieldsDigest(changes, fields)
    ) {
      throw draftChangedRefusal(id)
    }
  }
  // Filing and tagging also apply to a read-only row, which a definition write refuses.
  if (fields.every((field) => field === "folderId" || field === "tags")) {
    const [filed] = await organizeWorkflows([id], (stored) => {
      checkStored(stored)
      return changes
    })
    return filed?.row
  }
  return updateWorkflow(id, changes, { checkStored })
}

/**
 * Delete a workflow for a paired client, unless it was changed or published
 * somewhere since the client saw it. The client sees neither this Host's Apps
 * nor its latest runs, and its dialog says they stop with the workflow.
 *
 * `uncleared` says the workflow is gone and offline, but something it left
 * behind is still there. Asked again, this only clears the rest.
 */
export async function deleteWorkflowForClient({
  id,
  baseDigests,
  environments,
}: {
  id: string
  baseDigests?: string[]
  environments?: string[]
}): Promise<{ uncleared: string } | null> {
  try {
    await deleteWorkflow(
      id,
      baseDigests && environments ? { seen: { definitions: baseDigests, environments } } : {}
    )
    return null
  } catch (error) {
    if (error instanceof WorkflowCleanupError) return { uncleared: error.message }
    if (!(error instanceof WorkflowDeletionChangedError)) throw error
    throw error.changed === "definition"
      ? draftChangedRefusal(id)
      : new WorkflowRunRejectedError("deletion_scope_changed", error.message)
  }
}
