/**
 * An editor's Run, "Run from here" and "Run only this node" (WF-10, WF-15), on
 * either canvas: a draft PREVIEW of what the user saved, started wherever the
 * workflow lives and answered with a run id the client can open.
 *
 * The steps:
 *
 *  1. Blocking diagnostics stop the run before anything is saved or sent, and
 *     so does closing the form that asks for the workflow's start inputs.
 *  2. A dirty editor is saved first, so the run executes what is on screen.
 *     An edit made while that save was in flight is saved once more. The run is
 *     of the last copy saved, and says so when an edit came after it.
 *  3. Where this process owns its workflows (the desktop app, a standalone
 *     phone), the preview runs here, on the copy just saved.
 *  4. On a paired client the save went to the Host through the outbound
 *     queue. The preview waits for the Host to have applied every queued
 *     write for this workflow, then asks the Host to run ITS saved copy
 *     (`workflow_preview_run`), naming that copy by its content. A write the
 *     queue gave up on, one that has not landed in time, or a copy that is
 *     not the one saved here is reported instead of running something else.
 *
 * Running one step alone may have to run earlier steps for real. Whoever holds
 * the run history knows which, and refuses with the list until the person has
 * agreed to those steps (`confirmUpstream`).
 *
 * A Host refusal (not found, invalid graph, unknown step) comes back as
 * `refused` with the Host's reason; anything else is thrown.
 */

import { persistEditorWorkflow } from "@/lib/workflow/editor/persist-workflow"
import type { EditorStore } from "@/lib/workflow/editor/store"
import { transport } from "@/lib/tauri/transport-instance"
import type { RunWorkflowResult } from "@/lib/workflow/runtime/orchestrator"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"

import { workflowDefinitionDigest } from "./definition"
import type { startWorkflowPreviewRun, WorkflowPreviewMode } from "./host-commands"
import { awaitWorkflowHostWritesSettled } from "./host-writes"
import {
  unconfirmedUpstreamOf,
  workflowRunRefusalOf,
  type SingleStepUpstream,
} from "./run-rejection"
import { workflowWriteAuthority } from "./write-authority"

export type EditorPreviewRequest =
  { mode: "full" } | { mode: "from-step"; stepId: string } | { mode: "single-step"; stepId: string }

export type EditorPreviewOutcome =
  /** The run exists; open it at `/workflows/run?id=…&runId=…`. */
  | {
      status: "started"
      workflowId: string
      runId: string
      where: "host" | "local"
      /** How a run in this process ended, or that it stopped to wait. */
      completion?: Promise<RunWorkflowResult>
      /** Non-blocking diagnostics the run started with. */
      warningCount: number
      /** An edit made while the workflow was being saved is not in this run. */
      editedSinceSave: boolean
    }
  /** Error-severity diagnostics; nothing was saved or started. */
  | { status: "blocked"; errorCount: number; warningCount: number }
  /** The person closed the start input form, or did not agree to the earlier steps. */
  | { status: "cancelled" }
  /** The Host (or its queue) refused; `reason` is a stable code, `detail` its words. */
  | { status: "refused"; reason: string; detail: string }
  /** The Host has not applied the save yet; it stays queued. */
  | { status: "host-pending" }

/** How long a paired preview waits for the Host to apply the save it runs. */
export const HOST_WRITE_SETTLE_TIMEOUT_MS = 15_000

export interface EditorPreviewDeps {
  authority: () => "local" | "host"
  /** Start inputs for the run; undefined when the person decided against it. */
  askInputs: (scope: "full" | "partial") => Promise<Record<string, unknown> | undefined>
  /** Whether the earlier steps may run for real before the one that was asked for. */
  confirmUpstream: (upstream: SingleStepUpstream) => Promise<boolean>
  persist: typeof persistEditorWorkflow
  awaitHostWrites: typeof awaitWorkflowHostWritesSettled
  callHost: (command: "workflow_preview_run", payload: Record<string, unknown>) => Promise<unknown>
  startLocal: typeof startWorkflowPreviewRun
}

const defaultDeps: EditorPreviewDeps = {
  authority: workflowWriteAuthority,
  askInputs: async () => ({}),
  confirmUpstream: async () => false,
  persist: persistEditorWorkflow,
  awaitHostWrites: awaitWorkflowHostWritesSettled,
  callHost: (command, payload) => transport.call(command, payload),
  // The orchestrator loads only when this process runs the preview itself.
  startLocal: async (input, overrides) =>
    (await import("./host-commands")).startWorkflowPreviewRun(input, overrides),
}

/** Runs started from an editor have a person watching them (risk gates ask). */
const EDITOR_ORIGIN: WorkflowTriggeredFrom = { source: "ui" }

/** Save attempts for an editor that keeps changing while it saves. */
const MAX_SAVE_ATTEMPTS = 2

export async function startEditorPreviewRun(
  store: EditorStore,
  request: EditorPreviewRequest,
  overrides: Partial<EditorPreviewDeps> = {}
): Promise<EditorPreviewOutcome> {
  const deps: EditorPreviewDeps = { ...defaultDeps, ...overrides }
  const diagnostics = store.getState().recomputeDiagnostics()
  if (diagnostics.errorCount > 0) {
    return {
      status: "blocked",
      errorCount: diagnostics.errorCount,
      warningCount: diagnostics.warningCount,
    }
  }

  const inputs = await deps.askInputs(request.mode === "full" ? "full" : "partial")
  if (!inputs) return { status: "cancelled" }

  let workflow = store.getState().toWorkflow()
  let editedSinceSave = false
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS && store.getState().dirty; attempt++) {
    const saved = await deps.persist(store)
    workflow = saved.workflow
    editedSinceSave = saved.editedDuringSave
    if (!editedSinceSave) break
  }
  // The pins of a repro session are laid over the saved copy for this run only.
  const pinData = store.getState().reproSession?.pinData
  const carried = {
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    ...(pinData ? { pinData } : {}),
  }
  const mode: WorkflowPreviewMode = request.mode
  const stepId = request.mode === "full" ? undefined : request.stepId

  if (deps.authority() === "local") {
    const local = await withUpstreamConfirmed(deps, (confirmed) =>
      deps.startLocal(
        {
          workflowId: workflow.id,
          mode,
          ...(stepId ? { stepId } : {}),
          ...confirmed,
          ...carried,
          triggeredBy: EDITOR_ORIGIN,
        },
        { getWorkflow: async (id) => (id === workflow.id ? workflow : undefined) }
      )
    )
    if (!local) return { status: "cancelled" }
    const { runId, completion } = local
    return {
      status: "started",
      workflowId: workflow.id,
      runId,
      where: "local",
      completion,
      warningCount: diagnostics.warningCount,
      editedSinceSave,
    }
  }

  const settlement = await deps.awaitHostWrites(workflow.id, {
    timeoutMs: HOST_WRITE_SETTLE_TIMEOUT_MS,
  })
  if (settlement.outcome === "pending") return { status: "host-pending" }
  if (settlement.outcome === "refused") {
    return { status: "refused", reason: "host_write_refused", detail: settlement.error }
  }

  try {
    const answer = await withUpstreamConfirmed(deps, async (confirmed) => ({
      value: await deps.callHost("workflow_preview_run", {
        workflowId: workflow.id,
        definitionDigest: workflowDefinitionDigest(workflow),
        mode,
        ...(stepId ? { stepId } : {}),
        ...confirmed,
        ...carried,
      }),
    }))
    if (!answer) return { status: "cancelled" }
    const runId = (answer.value as { runId?: unknown } | null)?.runId
    if (typeof runId !== "string" || !runId) {
      throw new Error("workflow_preview_run answered without a run id")
    }
    return {
      status: "started",
      workflowId: workflow.id,
      runId,
      where: "host",
      warningCount: diagnostics.warningCount,
      editedSinceSave,
    }
  } catch (error) {
    const refusal = workflowRunRefusalOf(error)
    if (refusal) return { status: "refused", ...refusal }
    throw error
  }
}

/**
 * Start, and when that would run earlier steps nobody agreed to, ask and start
 * again with those. Undefined when the person did not agree. The list can grow
 * between the two starts; then it is asked about again.
 */
async function withUpstreamConfirmed<T>(
  { confirmUpstream }: Pick<EditorPreviewDeps, "confirmUpstream">,
  start: (confirmed: { confirmedUpstream?: string[] }) => Promise<T>
): Promise<T | undefined> {
  let confirmed: { confirmedUpstream?: string[] } = {}
  for (;;) {
    try {
      return await start(confirmed)
    } catch (error) {
      const refusal = workflowRunRefusalOf(error)
      const upstream = refusal && unconfirmedUpstreamOf(refusal)
      if (!upstream) throw error
      if (!(await confirmUpstream(upstream))) return undefined
      confirmed = { confirmedUpstream: upstream.runs }
    }
  }
}
