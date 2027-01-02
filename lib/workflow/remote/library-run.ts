/**
 * A workflow library's Run, where the workflow lives.
 *
 * What runs is what the person saw: the published version, or the saved draft
 * of an unpublished workflow. Once it is another one, the run is refused and
 * the person looks again, because what they entered was for the one shown.
 *
 * On a paired client the run is queued to the Host (`workflow_trigger_manual`),
 * which admits the published deployment and answers with the run, or refuses
 * with a reason the queue keeps (`lib/workflow/remote/host-commands.ts`). A
 * workflow the synced row says is not published is not queued at all: it
 * could only be refused. Its editor's Run previews the draft.
 *
 * Everywhere else the workflow runs here: the published deployment when there
 * is one, otherwise a preview of the saved draft.
 */

import { enqueueUnlessQueued } from "@/lib/db/mobile-outbound-queue"
import { getWorkflowRun } from "@/lib/db/workflows"
import { readFreshWorkflow } from "@/lib/workflow/library/fresh-workflow"
import type { FreshWorkflowRead } from "@/types/modules/ports/fresh-workflows"
import type { WorkflowEnvironment } from "@cognia/plugin-contract/types/workflow/deployment"
import type {
  VisualWorkflow,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"

import { declaredInputs, runInputSchema } from "@/lib/workflow/definition/published-interface"
import { askRunInputs } from "@/lib/workflow/runs/run-inputs-request"

import { workflowDefinitionDigest } from "./definition"
import type { startWorkflowPreviewRun, triggerPublishedWorkflowRun } from "./host-commands"
import { workflowRunRefusalOf } from "./run-rejection"
import { workflowWriteAuthority } from "./write-authority"

export type LibraryRunOutcome =
  /** Paired: waiting in the queue for the Host. */
  | { status: "queued" }
  /** Paired: a run of this workflow is already waiting; no second one. */
  | { status: "already-queued" }
  /** Paired: only a published workflow runs from the library. */
  | { status: "not-published" }
  /** The person closed the form that asks for start inputs. */
  | { status: "cancelled" }
  /** The run exists here. `waiting`: for a free slot of its workflow. */
  | { status: "started"; workflowId: string; runId: string; waiting?: true }
  /** Placement chose another Host for the published run. */
  | { status: "handed-off"; targetRef: string }
  /** Something else would run than what the person saw. Nothing started. */
  | { status: "changed" }
  | { status: "missing" }
  /** It follows a playbook that can no longer be compiled. */
  | { status: "source-unavailable"; skillId: string }
  /** It follows a playbook with steps this version cannot run. */
  | { status: "dormant"; count: number }
  /** Admission refused it. */
  | { status: "refused"; reason: string; detail: string }

/** The published version, or the saved draft, that somebody saw and means to run. */
export type LibraryRunSource =
  | { kind: "published"; environment?: WorkflowEnvironment; versionId?: string }
  | { kind: "draft"; definitionDigest?: string }

export interface LibraryRunRequest {
  workflow: Pick<VisualWorkflow, "id" | "name">
  source: LibraryRunSource
  /** What the run starts with. */
  input?: unknown
  /** See `StartWorkflowPreviewRunInput.ignorePins`. */
  ignorePins?: true
  triggeredBy?: WorkflowTriggeredFrom
}

export interface LibraryRunDeps {
  authority: () => "local" | "host"
  askInputs: typeof askRunInputs
  enqueueUnlessQueued: typeof enqueueUnlessQueued
  triggerPublished: typeof triggerPublishedWorkflowRun
  startPreview: (...args: Parameters<typeof startWorkflowPreviewRun>) => Promise<{ runId: string }>
  loadFresh: (workflowId: string) => Promise<FreshWorkflowRead>
  getRun: typeof getWorkflowRun
}

const defaultDeps: LibraryRunDeps = {
  authority: workflowWriteAuthority,
  askInputs: askRunInputs,
  enqueueUnlessQueued,
  // The orchestrator loads only on a phone that runs the workflow itself; a
  // paired phone's library never needs it.
  triggerPublished: async (input) =>
    (await import("./host-commands")).triggerPublishedWorkflowRun(input),
  startPreview: async (...args) =>
    (await import("./host-commands")).startWorkflowPreviewRun(...args),
  loadFresh: readFreshWorkflow,
  getRun: getWorkflowRun,
}

/** Refusals that say the library showed something else than what runs now. */
const CHANGED: ReadonlySet<string> = new Set([
  "deployment-changed",
  "deployment-not-found",
  "draft_changed",
])

/** A library Run has a person in front of it (risk gates ask them). */
const LIBRARY_ORIGIN: WorkflowTriggeredFrom = { source: "ui" }

export type LibraryRunTarget = Pick<
  VisualWorkflow,
  "id" | "name" | "nodes" | "interface" | "published" | "derivedFrom"
>

/** What a library row shows: its published version, or its draft. */
export function shownRunSource(workflow: LibraryRunTarget): LibraryRunSource {
  const { published, derivedFrom } = workflow
  if (published) {
    return { kind: "published", ...(published.versionId ? { versionId: published.versionId } : {}) }
  }
  // A compiled row is not a draft anybody wrote: its playbook is what runs.
  return derivedFrom
    ? { kind: "draft" }
    : { kind: "draft", definitionDigest: workflowDefinitionDigest(workflow as VisualWorkflow) }
}

/** Run what the row shows, after asking for the start inputs it declares. */
export async function runWorkflowFromLibrary(
  workflow: LibraryRunTarget,
  overrides: Partial<LibraryRunDeps> = {}
): Promise<LibraryRunOutcome> {
  const deps: LibraryRunDeps = { ...defaultDeps, ...overrides }

  const source = shownRunSource(workflow)
  if (source.kind === "draft" && deps.authority() === "host") return { status: "not-published" }

  const schema = runInputSchema(workflow)
  let input: Record<string, unknown> | undefined
  if (schema && declaredInputs(schema).length > 0) {
    input = await deps.askInputs({ name: workflow.name, schema })
    if (!input) return { status: "cancelled" }
  }
  return startLibraryRun({ workflow, source, ...(input ? { input } : {}) }, overrides)
}

/** Start the run a person asked for, and answer as soon as it is accepted. */
export async function startLibraryRun(
  { workflow, source, input, ignorePins, triggeredBy = LIBRARY_ORIGIN }: LibraryRunRequest,
  overrides: Partial<LibraryRunDeps> = {}
): Promise<LibraryRunOutcome> {
  const deps: LibraryRunDeps = { ...defaultDeps, ...overrides }
  const workflowId = workflow.id

  if (deps.authority() === "host") {
    // The command runs the production version, and nothing else.
    if (source.kind === "draft" || (source.environment ?? "production") !== "production") {
      return { status: "not-published" }
    }
    const { alreadyQueued } = await deps.enqueueUnlessQueued({
      command: "workflow_trigger_manual",
      payload: {
        workflowId,
        ...(source.versionId ? { versionId: source.versionId } : {}),
        ...(input === undefined ? {} : { input }),
      },
      label: workflow.name,
    })
    return alreadyQueued ? { status: "already-queued" } : { status: "queued" }
  }

  // A compiled row may come from an older playbook (ADR-0254 §2).
  const fresh = await deps.loadFresh(workflowId)
  if (fresh.status === "not-found") return { status: "missing" }
  if (fresh.status === "source-unavailable") {
    return {
      status: "source-unavailable",
      skillId: fresh.workflow.derivedFrom?.skillId ?? workflowId,
    }
  }
  if (fresh.dormantSteps > 0) return { status: "dormant", count: fresh.dormantSteps }

  try {
    if (source.kind === "draft") {
      if (fresh.workflow.published) return { status: "changed" }
      const { runId } = await deps.startPreview(
        {
          workflowId,
          mode: "full",
          ...(source.definitionDigest ? { definitionDigest: source.definitionDigest } : {}),
          ...(input === undefined ? {} : { inputs: input as Record<string, unknown> }),
          ...(ignorePins ? { ignorePins } : {}),
          triggeredBy,
        },
        { getWorkflow: async () => fresh.workflow }
      )
      return { status: "started", workflowId, runId }
    }
    const accepted = await deps.triggerPublished({
      workflowId,
      ...(source.environment ? { environment: source.environment } : {}),
      ...(source.versionId ? { versionId: source.versionId } : {}),
      ...(input === undefined ? {} : { input }),
      triggeredBy,
    })
    if (accepted.status !== "admitted") {
      return { status: "handed-off", targetRef: accepted.targetRef }
    }
    const { runId } = accepted
    const run = await deps.getRun(runId)
    return {
      status: "started",
      workflowId,
      runId,
      ...(run?.status === "pending" && run.queuedAt ? { waiting: true } : {}),
    }
  } catch (error) {
    const refusal = workflowRunRefusalOf(error)
    if (refusal && CHANGED.has(refusal.reason)) return { status: "changed" }
    if (refusal) return { status: "refused", ...refusal }
    throw error
  }
}
