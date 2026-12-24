/**
 * A workflow library's Run on a phone: a formal run of the PUBLISHED
 * workflow, where it lives.
 *
 * On a paired phone the run is queued to the Host (`workflow_trigger_manual`),
 * which admits the published deployment and answers with the run, or refuses
 * with a reason the queue keeps (`lib/workflow/remote/host-commands.ts`). A
 * workflow the synced row says is not published is not queued at all: it
 * could only be refused, and "queued" was the one thing the phone used to say
 * while the Host quietly ran nothing. Its editor's Run previews the draft.
 *
 * A standalone phone owns its workflows, and no queue runner serves it, so
 * the run happens here, the way the desktop library runs one: the published
 * deployment when there is one, otherwise a preview of the saved draft.
 *
 * Either way a workflow that declares start inputs asks for them first.
 */

import { enqueueUnlessQueued } from "@/lib/db/mobile-outbound-queue"
import type {
  VisualWorkflow,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"

import { declaredInputs, runInputSchema } from "@/lib/workflow/definition/published-interface"
import { askRunInputs } from "@/lib/workflow/runs/run-inputs-request"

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
  /** Standalone: the run exists here. */
  | { status: "started"; workflowId: string; runId: string }
  /** Standalone: placement chose another Host for the published run. */
  | { status: "handed-off"; targetRef: string }
  /** Standalone: admission refused it. */
  | { status: "refused"; reason: string; detail: string }

export interface LibraryRunDeps {
  authority: () => "local" | "host"
  askInputs: typeof askRunInputs
  enqueueUnlessQueued: typeof enqueueUnlessQueued
  triggerPublished: typeof triggerPublishedWorkflowRun
  startPreview: (input: Parameters<typeof startWorkflowPreviewRun>[0]) => Promise<{ runId: string }>
}

const defaultDeps: LibraryRunDeps = {
  authority: workflowWriteAuthority,
  askInputs: askRunInputs,
  enqueueUnlessQueued,
  // The orchestrator loads only on a phone that runs the workflow itself; a
  // paired phone's library never needs it.
  triggerPublished: async (input) =>
    (await import("./host-commands")).triggerPublishedWorkflowRun(input),
  startPreview: async (input) => (await import("./host-commands")).startWorkflowPreviewRun(input),
}

/** A library Run has a person in front of it (risk gates ask them). */
const LIBRARY_ORIGIN: WorkflowTriggeredFrom = { source: "ui" }

export type LibraryRunTarget = Pick<
  VisualWorkflow,
  "id" | "name" | "nodes" | "interface" | "published"
>

export async function runWorkflowFromLibrary(
  workflow: LibraryRunTarget,
  overrides: Partial<LibraryRunDeps> = {}
): Promise<LibraryRunOutcome> {
  const deps: LibraryRunDeps = { ...defaultDeps, ...overrides }

  const onHost = deps.authority() === "host"
  if (onHost && !workflow.published) return { status: "not-published" }

  const schema = runInputSchema(workflow)
  let inputs: Record<string, unknown> | undefined
  if (schema && declaredInputs(schema).length > 0) {
    inputs = await deps.askInputs({ name: workflow.name, schema })
    if (!inputs) return { status: "cancelled" }
  }

  if (onHost) {
    const { alreadyQueued } = await deps.enqueueUnlessQueued({
      command: "workflow_trigger_manual",
      payload: { workflowId: workflow.id, ...(inputs ? { input: inputs } : {}) },
      label: workflow.name,
    })
    return alreadyQueued ? { status: "already-queued" } : { status: "queued" }
  }

  try {
    if (!workflow.published) {
      const { runId } = await deps.startPreview({
        workflowId: workflow.id,
        mode: "full",
        ...(inputs ? { inputs } : {}),
        triggeredBy: LIBRARY_ORIGIN,
      })
      return { status: "started", workflowId: workflow.id, runId }
    }
    const accepted = await deps.triggerPublished({
      workflowId: workflow.id,
      ...(inputs ? { input: inputs } : {}),
      triggeredBy: LIBRARY_ORIGIN,
    })
    return accepted.status === "admitted"
      ? { status: "started", workflowId: workflow.id, runId: accepted.runId }
      : { status: "handed-off", targetRef: accepted.targetRef }
  } catch (error) {
    const refusal = workflowRunRefusalOf(error)
    if (refusal) return { status: "refused", ...refusal }
    throw error
  }
}
