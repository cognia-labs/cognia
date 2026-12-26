/**
 * Publish from a paired client: the Host mints the version from its own saved
 * draft, once every queued write for the workflow has reached it, and only when
 * that draft is the definition on this client's screen.
 *
 * Publishing arms triggers on somebody's machine, so it is never queued: it is
 * one approved call, made from the gesture that asks for it. A Host that waits
 * for a person throws `HostConsentRequiredError`, and nothing is published.
 */

import { getDb } from "@/lib/db/schema"
import { withInteractiveApproval } from "@/lib/tauri/interactive-approval"
import { transport } from "@/lib/tauri/transport-instance"
import type { PublishOptions } from "@/lib/workflow/publish/publication-lifecycle"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

import { workflowDefinitionDigest } from "./definition"
import { HOST_WRITE_SETTLE_TIMEOUT_MS } from "./editor-preview-run"
import type { PublishedWorkflowDraft } from "./host-commands"
import { awaitWorkflowHostWritesSettled } from "./host-writes"
import { workflowRunRefusalOf } from "./run-rejection"

export type HostPublishOutcome =
  | ({ status: "published" } & PublishedWorkflowDraft)
  /** The Host (or its queue) refused; `reason` is a stable code, `detail` its words. */
  | { status: "refused"; reason: string; detail: string }
  /** The Host has not applied the last save yet; it stays queued. */
  | { status: "host-pending" }

export async function publishWorkflowOnHost(
  workflow: VisualWorkflow,
  { versionName, releaseNotes }: Pick<PublishOptions, "versionName" | "releaseNotes"> = {}
): Promise<HostPublishOutcome> {
  const settlement = await awaitWorkflowHostWritesSettled(workflow.id, {
    timeoutMs: HOST_WRITE_SETTLE_TIMEOUT_MS,
  })
  if (settlement.outcome === "pending") return { status: "host-pending" }
  if (settlement.outcome === "refused") {
    return { status: "refused", reason: "host_write_refused", detail: settlement.error }
  }
  const command = "workflow_publish"
  try {
    const answer = await transport.call<PublishedWorkflowDraft>(
      command,
      await withInteractiveApproval(command, {
        id: workflow.id,
        definitionDigest: workflowDefinitionDigest(workflow),
        ...(versionName ? { versionName } : {}),
        ...(releaseNotes ? { releaseNotes } : {}),
      })
    )
    // The next pull says the same; until it comes the library still said "draft".
    await getDb().workflows.update(workflow.id, {
      published: answer.published,
      interface: answer.interface,
    })
    return { status: "published", ...answer }
  } catch (error) {
    const refusal = workflowRunRefusalOf(error)
    if (refusal) return { status: "refused", ...refusal }
    throw error
  }
}
