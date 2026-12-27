import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowApp } from "@/types/workflow/app"
import type { WorkflowDeployment } from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import { describeWorkflowDeletion } from "./deletion-impact"

beforeEach(setupDbTestFixture())

const accountId = () => getActiveAccountId()

it("names what is live and counts what has not ended, for these workflows only", async () => {
  const deployment = (workflowId: string, environment: string, status = "active") =>
    ({
      id: `${workflowId}:${environment}`,
      accountId: accountId(),
      workflowId,
      environment,
      versionId: "v",
      revision: 1,
      status,
    }) as WorkflowDeployment
  const app = (slug: string, workflowId: string, title: string | undefined, online = true) =>
    ({
      id: slug,
      accountId: accountId(),
      workflowId,
      slug,
      ...(online ? { currentReleaseId: "r" } : {}),
      draft: { localized: title ? { en: { title }, "zh-CN": { title: `${title}（中）` } } : {} },
    }) as unknown as WorkflowApp
  const run = (id: string, workflowId: string, status: string) =>
    ({ id, workflowId, status, startedAt: 1 }) as WorkflowRunRow
  await getDb().workflowDeployments.bulkPut([
    deployment("wf_a", "staging"),
    deployment("wf_a", "production"),
    deployment("wf_b", "production"),
    deployment("wf_b", "canary", "disabled"),
    deployment("wf_other", "development"),
  ])
  await getDb().workflowApps.bulkPut([
    app("review", "wf_a", "Review desk"),
    app("untitled", "wf_b", undefined),
    app("offline", "wf_b", "Offline", false),
    app("other", "wf_other", "Other"),
  ])
  await getDb().workflowRuns.bulkPut([
    run("r1", "wf_a", "running"),
    run("r2", "wf_b", "pending"),
    run("r3", "wf_b", "succeeded"),
    run("r4", "wf_other", "running"),
  ])

  await expect(describeWorkflowDeletion(["wf_a", "wf_b"], "en")).resolves.toEqual({
    environments: ["production", "staging"],
    apps: ["Review desk", "untitled"],
    runs: 2,
  })
  expect((await describeWorkflowDeletion(["wf_a"], "zh-CN")).apps).toEqual(["Review desk（中）"])
  await expect(describeWorkflowDeletion(["wf_gone"], "en")).resolves.toEqual({
    environments: [],
    apps: [],
    runs: 0,
  })
})
