import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import { countUnfinishedWorkflowRuns } from "@/lib/workflow/runtime/run-admission"

/** What stops when some workflows are deleted, as far as this device knows. */
export interface WorkflowDeletionImpact {
  /** Environments one of them is live in. */
  environments: string[]
  /** Titles of their Apps that are online. */
  apps: string[]
  /** Runs that have not ended, queued ones included. */
  runs: number
}

export async function describeWorkflowDeletion(
  workflowIds: readonly string[],
  locale: string
): Promise<WorkflowDeletionImpact> {
  const db = getDb()
  const accountId = getActiveAccountId()
  const [deployments, apps, runs] = await Promise.all([
    db.workflowDeployments
      .where("workflowId")
      .anyOf(workflowIds)
      .filter((row) => row.accountId === accountId && row.status === "active")
      .toArray(),
    db.workflowApps
      .where("workflowId")
      .anyOf(workflowIds)
      .filter((app) => app.accountId === accountId && Boolean(app.currentReleaseId))
      .toArray(),
    Promise.all(workflowIds.map(countUnfinishedWorkflowRuns)),
  ])
  return {
    environments: [...new Set(deployments.map(({ environment }) => environment))].sort(),
    apps: apps.map(({ draft: { localized }, slug }) => {
      const content = locale === "zh-CN" ? localized["zh-CN"] : localized.en
      return content?.title || slug
    }),
    runs: runs.reduce((sum, count) => sum + count, 0),
  }
}
