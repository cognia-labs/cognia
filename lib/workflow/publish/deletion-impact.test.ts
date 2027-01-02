import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowApp } from "@/types/workflow/app"
import type { WorkflowDeployment } from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowRow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import {
  assertDeletionSeen,
  describeWorkflowDeletion,
  unusedDeletionScope,
  type WorkflowDeletionScope,
} from "./deletion-impact"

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
    seen: {
      wf_a: {
        definitions: [],
        environments: ["production", "staging"],
        appIds: ["review"],
        runIds: ["r1"],
      },
      wf_b: {
        definitions: [],
        environments: ["production"],
        appIds: ["untitled"],
        runIds: ["r2"],
      },
    },
  })
  expect((await describeWorkflowDeletion(["wf_a"], "zh-CN")).apps).toEqual(["Review desk（中）"])
  await expect(describeWorkflowDeletion(["wf_gone"], "en")).resolves.toEqual({
    environments: [],
    apps: [],
    runs: 0,
    seen: { wf_gone: { definitions: [], environments: [], appIds: [], runIds: [] } },
  })
})

describe("assertDeletionSeen", () => {
  const WORKFLOW = { id: "wf", name: "Seen", nodes: [], edges: [] } as unknown as WorkflowRow
  const check = (seen: WorkflowDeletionScope) => {
    const db = getDb()
    return db.transaction(
      "r",
      [db.workflows, db.workflowDeployments, db.workflowApps, db.workflowRuns],
      () => assertDeletionSeen("wf", seen)
    )
  }
  const refused = (changed: "definition" | "scope") =>
    expect.objectContaining({ name: "WorkflowDeletionChangedError", workflowId: "wf", changed })

  beforeEach(() => getDb().workflows.put(WORKFLOW))

  it("lets through what was shown, and less than that", async () => {
    await expect(check(unusedDeletionScope(WORKFLOW))).resolves.toBeUndefined()
    await expect(
      check({
        ...unusedDeletionScope(WORKFLOW),
        environments: ["staging"],
        appIds: ["gone"],
        runIds: ["ended"],
      })
    ).resolves.toBeUndefined()
    await getDb().workflows.clear()
    await expect(check({ definitions: ["any"], environments: [] })).resolves.toBeUndefined()
  })

  it("refuses another definition", async () => {
    const seen = unusedDeletionScope(WORKFLOW)
    await getDb().workflows.put({ ...WORKFLOW, name: "Edited" })
    await expect(check(seen)).rejects.toEqual(refused("definition"))
  })

  it("refuses an environment, an App or a run nobody was shown", async () => {
    const seen = unusedDeletionScope(WORKFLOW)
    const added: Array<[keyof WorkflowDeletionScope, () => Promise<unknown>]> = [
      [
        "environments",
        () =>
          getDb().workflowDeployments.put({
            id: "d",
            accountId: accountId(),
            workflowId: "wf",
            environment: "production",
            status: "active",
          } as WorkflowDeployment),
      ],
      [
        "appIds",
        () =>
          getDb().workflowApps.put({
            id: "app",
            accountId: accountId(),
            workflowId: "wf",
            slug: "app",
            currentReleaseId: "r",
            draft: { localized: {} },
          } as unknown as WorkflowApp),
      ],
      [
        "runIds",
        () =>
          getDb().workflowRuns.put({
            id: "run",
            workflowId: "wf",
            status: "pending",
            startedAt: 1,
          } as WorkflowRunRow),
      ],
    ]
    for (const [field, add] of added) {
      await add()
      await expect(check(seen)).rejects.toEqual(refused("scope"))
      // Who cannot see it is not held to it, except for the environments.
      const { [field]: _unseen, ...rest } = seen
      if (field !== "environments") {
        await expect(check(rest as WorkflowDeletionScope)).resolves.toBeUndefined()
      }
      await Promise.all([
        getDb().workflowDeployments.clear(),
        getDb().workflowApps.clear(),
        getDb().workflowRuns.clear(),
      ])
    }
  })
})
