import { expect, test, type Response } from "@/tests/e2e/fixtures/test"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import { MOCK_COMPANION_TENANT_ID } from "./mock-v2-server"
import { bootstrapCogniaMobile, bootstrapStandaloneMobile, readDexieRow } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import { seedWorkflow } from "../helpers/seed-workflow"
import { assertLatestRunStatus, readRuns, readStepOutput } from "../helpers/workflow-spec-helpers"
import {
  bootstrapMirroredPhone,
  companionConfigSecureStorage,
  expectDeliveredCommands,
  hostCalls,
  mockV2BaseUrl,
  setPairedPhoneOnline,
  provisionMockCompanionConfig,
  waitForPairedHost,
} from "./companion-fixture"

function publishedWorkflow(workflowId: string) {
  const now = Date.now()
  const deployment = {
    id: "paired-prod",
    accountId: MOCK_COMPANION_TENANT_ID,
    workflowId,
    environment: "production",
    versionId: "v1",
    revision: 1,
    status: "active",
    createdAt: now,
    updatedAt: now,
  } as const
  const workflow: WorkflowRow = {
    id: workflowId,
    schemaVersion: 2,
    name: "Paired workflow",
    folderId: "root",
    createdAt: now,
    updatedAt: now,
    nodes: [
      {
        id: "n_trigger",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Manual", params: {} },
      },
    ],
    edges: [],
    settings: DEFAULT_WORKFLOW_SETTINGS,
    published: {
      at: now,
      toolName: "paired_workflow",
      versionId: deployment.versionId,
      deploymentId: deployment.id,
      deploymentRevision: deployment.revision,
    },
  }
  return { now, deployment, workflow }
}

test.describe("mobile — workflow surface", () => {
  test("opens a workflow from the library and reaches its editor workbench", async ({ page }) => {
    await bootstrapStandaloneMobile(page, undefined, "/workflows")
    const wfId = await seedWorkflow(page, "manual-ai")
    await page
      .getByTestId(`workflow-row-${wfId}`)
      .getByRole("link", { name: /E2E Manual AI/ })
      .click()
    await expect(page).toHaveURL(
      (url) => url.pathname === "/workflows/editor" && url.searchParams.get("id") === wfId
    )
    await expect(page.getByRole("heading", { name: "E2E Manual AI" })).toBeVisible()
    await page.getByTestId("mobile-editor-menu").click()
    await page.getByTestId("mobile-editor-menu-workbench").click()
    await expect(page.getByTestId("context-workbench-mobile-sheet")).toBeVisible()
  })

  test("@critical a standalone Run executes the saved branch and reopens its result", async ({
    page,
  }) => {
    await bootstrapStandaloneMobile(page, undefined, "/workflows")
    const wfId = await seedWorkflow(page, "branch")
    await page.getByTestId(`workflow-trigger-${wfId}`).click()
    await assertLatestRunStatus(page, wfId, "succeeded")
    const runs = await readRuns(page, wfId)
    expect(runs).toHaveLength(1)
    const [run] = runs
    expect(await readStepOutput(page, wfId, "n_true")).toMatchObject({
      variable: "result",
      value: "yes",
    })
    expect(
      run.events.some((event) => event.stepId === "n_false" && event.type === "step_completed")
    ).toBe(false)

    await page.reload()
    const recent = page.getByTestId(`recent-run-${run.id}`)
    await expect(recent).toContainText("E2E Branch")
    await expect(recent.locator("[data-status]")).toHaveAttribute("data-status", "succeeded")
    await recent.click()
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/workflows/run" &&
        url.searchParams.get("id") === wfId &&
        url.searchParams.get("runId") === run.id
    )
    await expect(page.getByTestId("run-detail-reproduce")).toBeVisible()
    expect(await readRuns(page, wfId)).toMatchObject([{ id: run.id, status: "succeeded" }])
  })

  test("@critical a paired phone explains why a draft cannot run and queues nothing", async ({
    page,
  }) => {
    const baseUrl = process.env.E2E_V2_BASE_URL
    if (!baseUrl) throw new Error("Companion mock unavailable")
    const config = await provisionMockCompanionConfig(baseUrl)
    await injectCapacitor(page, { secureStorage: companionConfigSecureStorage(config) })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired", {}, "/workflows")
    await waitForPairedHost(page)
    const wfId = await seedWorkflow(page, "branch")
    await page.getByTestId(`workflow-trigger-${wfId}`).click()
    await expect(page.getByText(/E2E Branch isn't published yet/)).toBeVisible()
    await expect(page.getByTestId(`workflow-sending-${wfId}`)).toHaveCount(0)
    const commands = await page.evaluate(async () =>
      (await window.__cogniaReadMobileOutbound!()).map((row) => row.command)
    )
    expect(commands).not.toContain("workflow_trigger_manual")
    expect(await readRuns(page, wfId)).toEqual([])
  })

  test("@critical cancelling preserves a published workflow and an incomplete offline deletion retries with a fresh key", async ({
    page,
  }) => {
    const { workflow, deployment } = publishedWorkflow(`wf_delete_${crypto.randomUUID()}`)
    const { id } = workflow
    await bootstrapMirroredPhone(
      page,
      {
        workflows: [workflow],
        workflowDeployments: [deployment],
        incompleteDeletion: { id, reason: "Scheduled task cleanup is still pending" },
      },
      "/workflows"
    )
    const row = page.getByTestId(`workflow-row-${id}`)
    const openDelete = async () => {
      await row.getByRole("link").hover()
      await page.mouse.down()
      try {
        await expect(page.getByTestId("workflow-row-actions-sheet")).toBeVisible()
      } finally {
        await page.mouse.up()
      }
      await page.getByTestId("workflow-action-delete").click()
      await expect(page.getByTestId("workflow-delete-alert")).toContainText(workflow.name)
      await expect(page.getByTestId("workflow-delete-impact")).toBeVisible()
    }
    const jobs = () =>
      page.evaluate(
        async (workflowId) =>
          (await window.__cogniaReadMobileOutbound!())
            .filter((job) => job.command === "workflow_delete" && job.payload.id === workflowId)
            .map(({ id, payload, status, idempotencyKey }) => ({
              id,
              payload,
              status,
              idempotencyKey,
            })),
        id
      )
    const deliveries = async () =>
      (await hostCalls()).flatMap((call) => {
        if (call.command !== "workflow_delete") return []
        const { adminLease, ...payload } = call.body as Record<string, unknown>
        return payload.id === id
          ? [{ payload, approved: Boolean(adminLease), key: call.idempotencyKey }]
          : []
      })

    const mirroredDeployment = () =>
      readDexieRow(page, { table: "workflowDeployments", key: deployment.id })
    await expect(row).toBeVisible()
    await expect.poll(mirroredDeployment).toMatchObject(deployment)
    await setPairedPhoneOnline(page, false)
    await openDelete()
    await page.getByTestId("workflow-delete-cancel").click()
    await expect(page.getByTestId("workflow-delete-alert")).toBeHidden()
    await expect(row).toBeVisible()
    expect(await jobs()).toEqual([])
    expect(await mirroredDeployment()).toMatchObject(deployment)
    await openDelete()
    await page.getByTestId("workflow-delete-confirm").click()
    await expect(row).toHaveCount(0)
    const payload = {
      id,
      baseDigests: [workflowDefinitionDigest(workflow)],
      environments: [deployment.environment],
    }
    await expect.poll(mirroredDeployment).toMatchObject({
      workflowId: id,
      accountId: deployment.accountId,
      status: "disabled",
      revision: deployment.revision + 1,
    })
    await expect.poll(jobs).toEqual([
      {
        id: expect.any(String),
        payload,
        status: "pending",
        idempotencyKey: expect.stringMatching(/\S/),
      },
    ])
    const queued = await jobs()
    expect(await deliveries()).toEqual([])

    await setPairedPhoneOnline(page, true)
    await expect(page.getByText(/The host will be asked to clear it again/)).toContainText(
      workflow.name
    )
    await expect.poll(jobs, { timeout: 15_000 }).toEqual([
      {
        ...queued[0],
        status: "sent",
        idempotencyKey: expect.stringMatching(/\S/),
      },
    ])
    const [sent] = await jobs()
    expect(sent.idempotencyKey).not.toBe(queued[0].idempotencyKey)
    expect(await deliveries()).toEqual([
      { payload, approved: true, key: queued[0].idempotencyKey },
      { payload, approved: true, key: sent.idempotencyKey },
    ])
    await expect(row).toHaveCount(0)
  })

  test("@critical @quick a published workflow tapped twice offline reaches the Host once", async ({
    page,
  }) => {
    const workflowId = "wf_e2e_paired"
    const { now, deployment, workflow } = publishedWorkflow(workflowId)
    const payload = { workflowId, versionId: deployment.versionId }
    const result = {
      id: "host-only-manual-run",
      status: "succeeded",
      startedAt: now + 1,
      completedAt: now + 32,
    } as const
    await bootstrapMirroredPhone(
      page,
      {
        workflowDeployments: [deployment],
        workflows: [workflow],
        manualWorkflowRun: {
          ...payload,
          ...result,
          triggerKind: "trigger.manual",
          triggerPayload: {},
          workflowSnapshot: workflow,
        },
      },
      "/workflows"
    )
    const run = page.getByTestId(`workflow-trigger-${workflowId}`)
    const state = page.getByTestId(`workflow-sending-${workflowId}`)
    const recent = page.getByTestId(`recent-run-${result.id}`)
    const triggerUrl = `${mockV2BaseUrl()}/api/_rpc/workflow_trigger_manual`
    const replies: Response[] = []
    page.on("response", (response) => {
      if (response.request().method() === "POST" && response.url() === triggerUrl)
        replies.push(response)
    })
    const triggerKeys = () =>
      page.evaluate(async () =>
        (await window.__cogniaReadMobileOutbound!())
          .filter((row) => row.command === "workflow_trigger_manual")
          .map((row) => row.idempotencyKey)
      )
    await expect(run).toBeVisible()
    await setPairedPhoneOnline(page, false)
    await run.click()
    await expect(state).toHaveAttribute("data-state", "queued")
    await run.click()
    await expect(page.getByText(/Paired workflow is already queued/)).toBeVisible()
    const queued = await triggerKeys()
    expect(queued).toEqual([expect.stringMatching(/\S/)])
    expect(replies).toHaveLength(0)
    expect(await readRuns(page, workflowId)).toEqual([])
    await expect(recent).toHaveCount(0)

    await setPairedPhoneOnline(page, true)
    await expectDeliveredCommands(page, "workflow_trigger_manual", [payload])
    await expect(state).toHaveCount(0)
    expect(replies).toHaveLength(1)
    expect(await replies[0].json()).toMatchObject({
      result: { status: "admitted", runId: result.id },
    })
    const expectHostRun = async () => {
      await expect(recent).toContainText(workflow.name)
      await expect(recent.locator("[data-status]")).toHaveAttribute("data-status", result.status)
      expect(await readRuns(page, workflowId)).toMatchObject([result])
      expect(await triggerKeys()).toEqual(queued)
      expect(replies).toHaveLength(1)
    }
    await expectHostRun()
    await page.reload({ waitUntil: "domcontentloaded" })
    await waitForPairedHost(page)
    await expectHostRun()
  })
})
