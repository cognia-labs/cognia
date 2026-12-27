import Dexie from "dexie"

import { httpCredentialIdsOf } from "@/lib/credentials/http-credential"
import { deleteHttpCredential } from "@/lib/credentials/http-credential-store"
import { getDb } from "@/lib/db/schema"
import { ACTIVE_WORKFLOW_RUN_STATUSES } from "@/lib/workflow/runtime/run-admission"
import type { WorkflowDependencyLock } from "@cognia/plugin-contract/types/workflow/deployment"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

type KeyHolder = Pick<VisualWorkflow, "credentials" | "nodes">

function lockedVersionIds(lock: WorkflowDependencyLock | undefined): string[] {
  return Object.values(lock?.workflows ?? {}).flatMap((binding) => [
    binding.versionId,
    ...lockedVersionIds(binding.dependencyLock),
  ])
}

/**
 * `used`: the keys something stored can still send. `stranded`: the keys of
 * versions nothing can start any more. A workflow that exists can go back to
 * any of its versions, and its App releases and the runs in progress also reach
 * the versions they locked. A run that was told to stop sends nothing more.
 */
async function readKeyUse(): Promise<{ used: Set<string>; stranded: Set<string> }> {
  const db = getDb()
  const [workflows, versions, releases, runs] = await db.transaction(
    "r",
    [db.workflows, db.workflowVersions, db.workflowAppReleases, db.workflowRuns],
    () =>
      Promise.all([
        db.workflows.toArray(),
        db.workflowVersions.toArray(),
        db.workflowAppReleases.toArray(),
        Promise.all(
          ACTIVE_WORKFLOW_RUN_STATUSES.map((status) =>
            db.workflowRuns
              .where("[status+startedAt+workflowId]")
              .between([status, Dexie.minKey], [status, Dexie.maxKey])
              .filter((run) => run.cancelRequestedAt === undefined)
              .toArray()
          )
        ).then((rows) => rows.flat()),
      ])
  )
  const existing = new Set(workflows.map(({ id }) => id))
  const locked = new Set([
    ...releases
      .filter(({ workflowId }) => existing.has(workflowId))
      .flatMap(({ dependencyLock }) => lockedVersionIds(dependencyLock)),
    ...runs.flatMap(({ dependencyLock }) => lockedVersionIds(dependencyLock)),
  ])
  const isReachable = ({ id, workflowId }: (typeof versions)[number]) =>
    existing.has(workflowId) || locked.has(id)
  const keysOf = (holders: KeyHolder[]) => new Set(holders.flatMap(httpCredentialIdsOf))
  return {
    used: keysOf([
      ...workflows,
      ...versions.filter(isReachable).map(({ definition }) => definition),
      ...runs.map(({ workflowSnapshot }) => workflowSnapshot),
    ]),
    stranded: keysOf(versions.filter((row) => !isReachable(row)).map((row) => row.definition)),
  }
}

/**
 * Remove the stored keys that `removed` named and nothing can use any more,
 * and with them the keys an earlier delete had to leave to whoever still used
 * them then. Rejects with what kept a key from being removed.
 */
export async function deleteUnusedHttpCredentials(removed: readonly KeyHolder[]): Promise<void> {
  const { used, stranded } = await readKeyUse()
  const candidates = new Set([...removed.flatMap(httpCredentialIdsOf), ...stranded])
  const results = await Promise.allSettled(
    [...candidates].filter((id) => !used.has(id)).map((id) => deleteHttpCredential(id))
  )
  const failed = results.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}
