import { getDb } from "@/lib/db/schema"
import { getSharedLinkByCode } from "@/lib/db/shared-links"
import { resolvePublishedWorkflowApp } from "@/lib/db/workflow-apps"
import {
  createShareLink,
  revokeShareLink,
  ShareNotConfiguredError,
  SharePayloadTooLargeError,
  ShareRequestError,
} from "@/lib/share/client"
import { sha256Hex } from "@/lib/share/hash"
import type { ResolvedWorkflowAppRelease } from "@/types/workflow/app"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { authorizeWorkflowAppRequest, type WorkflowAppRequestActor } from "./app-execution"
import { getWorkflowAppRun, judgeWorkflowAppRunDisclosure } from "./app-api-service"
import { judgePlacedWorkflowAppRunDisclosure } from "./app-run-placement"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import { assertPersonalSink, PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { bindPersonalShareSnapshot } from "@/lib/share/personal-snapshot"

const DEFAULT_SHARE_TTL_SECONDS = 7 * 24 * 60 * 60
const MAX_SHARE_TTL_SECONDS = 30 * 24 * 60 * 60

export class WorkflowResultSharingError extends Error {
  constructor(
    readonly code:
      | "app_not_found"
      | "result_sharing_disabled"
      | "invalid_share_ttl"
      | "share_not_found"
      | "share_service_unavailable"
      | "share_payload_too_large",
    message: string
  ) {
    super(message)
    this.name = "WorkflowResultSharingError"
  }
}

async function throughShareService<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof SharePayloadTooLargeError) {
      throw new WorkflowResultSharingError(
        "share_payload_too_large",
        "The workflow result is too large to share"
      )
    }
    if (error instanceof ShareNotConfiguredError || error instanceof ShareRequestError) {
      throw new WorkflowResultSharingError(
        "share_service_unavailable",
        "The result sharing service is unavailable"
      )
    }
    throw error
  }
}

async function publishedApp(
  accountId: string,
  appSlug: string
): Promise<ResolvedWorkflowAppRelease> {
  const resolved = await resolvePublishedWorkflowApp(accountId, appSlug)
  if (!resolved) {
    throw new WorkflowResultSharingError("app_not_found", "Published app was not found")
  }
  return resolved
}

async function ownerScope(
  resolved: ResolvedWorkflowAppRelease,
  actor: WorkflowAppRequestActor
): Promise<string> {
  const { caller } = authorizeWorkflowAppRequest(resolved.release, actor)
  return `workflow-result:${resolved.app.id}:${await sha256Hex(caller)}`
}

export async function createWorkflowResultShare(input: {
  accountId: string
  appSlug: string
  runId: string
  actor: WorkflowAppRequestActor
  ttlSeconds?: number
}) {
  const resolved = await publishedApp(input.accountId, input.appSlug)
  if (!resolved.release.snapshot.resultSharing.enabled) {
    throw new WorkflowResultSharingError(
      "result_sharing_disabled",
      "Result sharing is disabled for this release"
    )
  }
  const ttlSeconds =
    input.ttlSeconds ??
    resolved.release.snapshot.resultSharing.defaultTtlSeconds ??
    DEFAULT_SHARE_TTL_SECONDS
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > MAX_SHARE_TTL_SECONDS) {
    throw new WorkflowResultSharingError(
      "invalid_share_ttl",
      "Result shares must expire between 1 minute and 30 days"
    )
  }
  const run = await getWorkflowAppRun(input)
  const localized =
    resolved.release.snapshot.localized.en ?? resolved.release.snapshot.localized["zh-CN"]
  const scopedOwner = await ownerScope(resolved, input.actor)
  const payload = {
    kind: "workflow-result" as const,
    mime: "application/json",
    encoding: "utf8" as const,
    title: localized?.title ?? resolved.app.slug,
    data: JSON.stringify({
      schemaVersion: 1,
      app: { slug: resolved.app.slug, kind: resolved.app.kind },
      releaseId: resolved.release.id,
      run,
    }),
  }
  // getWorkflowAppRun has already checked the canonical invocation's owner.
  // The returned run id, not an unvalidated request/plugin field, is provenance.
  const label = "public workflow result"
  const checkPersonal = async () => {
    // A run placed on another Host carries its personal taint there; that
    // Host makes the verdict on this exact payload (ADR-0136 placement).
    const remote = await judgeWorkflowAppRunDisclosure({
      ...input,
      runId: run.runId,
      payload: payload.data,
      label,
    })
    if (remote) {
      if (remote.outcome !== "allow")
        throw new PersonalSinkWithheldError(remote.persons, remote.reason)
      return
    }
    await assertPersonalSink(
      { executionRunId: workflowExecutionRunId(run.runId) },
      { kind: "unknown", label },
      payload.data,
      { kind: "public-share", workflowRunId: run.runId }
    )
  }
  await checkPersonal()
  bindPersonalShareSnapshot(payload, checkPersonal)
  return throughShareService(() =>
    createShareLink({
      payload,
      ttlSeconds,
      ownerScope: scopedOwner,
    })
  )
}

/**
 * Enforce run ownership, execution-Host authority, and personal-sink disclosure
 * for any public share derived from a `WorkflowRunRow` (for example, an A2UI
 * interactive page built from Run Detail). Mirrors `createWorkflowResultShare`.
 */
export async function assertWorkflowRunPublicShareAllowed(
  run: Pick<WorkflowRunRow, "id" | "workflowId" | "executionBinding">,
  payload: string,
  label = "public workflow interactive page"
): Promise<void> {
  // Paired companions hold only a mirror of runs executed on a remote Host
  // where personal taint and invocation ownership live.
  if (workflowWriteAuthority() === "host") {
    throw new PersonalSinkWithheldError(
      [],
      "Workflow run executed on a remote Host; share from the executing Host"
    )
  }

  const db = getDb()
  const invocationId = run.executionBinding?.invocationId
  const invocation = invocationId
    ? await db.workflowInvocations.get(invocationId)
    : await db.workflowInvocations.where("runId").equals(run.id).first()

  if (invocationId && (!invocation || (invocation.runId && invocation.runId !== run.id))) {
    throw new PersonalSinkWithheldError([], "Workflow run ownership could not be verified")
  }

  // Placed runs carry their personal taint on the executing Host (ADR-0136).
  if (invocation?.placement) {
    const verdict = await judgePlacedWorkflowAppRunDisclosure(invocation, { payload, label })
    if (verdict.outcome !== "allow") {
      throw new PersonalSinkWithheldError(verdict.persons, verdict.reason)
    }
    return
  }

  const localRun = await db.workflowRuns.get(run.id)
  if (!localRun || localRun.workflowId !== run.workflowId) {
    throw new PersonalSinkWithheldError([], "Workflow run record not found in active account")
  }

  await assertPersonalSink(
    { executionRunId: workflowExecutionRunId(localRun.id) },
    { kind: "unknown", label },
    payload,
    { kind: "public-share", workflowRunId: localRun.id }
  )
}

export async function revokeWorkflowResultShare(input: {
  accountId: string
  appSlug: string
  code: string
  actor: WorkflowAppRequestActor
}): Promise<void> {
  const resolved = await publishedApp(input.accountId, input.appSlug)
  const [row, expectedOwnerScope] = await Promise.all([
    getSharedLinkByCode(input.code),
    ownerScope(resolved, input.actor),
  ])
  if (!row || row.kind !== "workflow-result" || row.ownerScope !== expectedOwnerScope) {
    throw new WorkflowResultSharingError("share_not_found", "Result share was not found")
  }
  await throughShareService(() => revokeShareLink(input.code))
}
