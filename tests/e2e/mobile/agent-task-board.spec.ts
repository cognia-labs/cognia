import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { readDexieRow } from "../helpers/db-reset"
import { bootstrapMirroredPhone, mockV2BaseUrl, waitForPairedHost } from "./companion-fixture"

async function waitForOnlineBoard(page: Page) {
  await waitForPairedHost(page)
  await expect(page.getByTestId("agent-task-board")).toBeVisible()
  await expect(page.getByTestId("offline-banner")).toHaveCount(0)
}

async function openPairedTask(page: Page, operation: "agent_task_comment" | "agent_task_move") {
  const now = Date.now()
  const agent = {
    id: "release-reviewer",
    name: "Release reviewer",
    description: "Reviews release notes",
    systemPrompt: "Review the supplied notes.",
    model: "claude-sonnet-4-6",
    createdAt: now,
    updatedAt: now,
  }
  const task: AgentTask = {
    id: "review-changelog",
    agentId: agent.id,
    title: "Review changelog",
    description: "Compare the last two releases",
    approvalPolicy: "manual",
    status: "pending",
    priority: "normal",
    dependencies: [],
    tags: [],
    order: 0,
    latestAttemptNo: 0,
    comments: [],
    createdAt: now,
    updatedAt: now,
    revision: 1,
  }
  const attempts: AgentTaskAttempt[] = []
  const pushReview = (text: string) => {
    const at = Math.max(Date.now(), task.updatedAt + 1)
    const attemptNo = attempts.length + 1
    const id = `${task.id}-${attemptNo}`
    attempts.push({
      id,
      taskId: task.id,
      agentId: agent.id,
      attemptNo,
      status: "review",
      result: JSON.stringify({ text }),
      createdAt: at,
      updatedAt: at,
    })
    task.status = "review"
    task.latestAttemptNo = attemptNo
    task.latestAttemptId = id
    task.revision++
    task.updatedAt = at
  }
  if (operation === "agent_task_move") pushReview("First draft without sources")
  const tables = { characters: [agent], agentTasks: [task], agentTaskAttempts: attempts }
  const leases: string[] = []
  const calls: Record<string, unknown>[] = []
  await page.route(`${mockV2BaseUrl()}/api/_rpc/**`, async (route) => {
    const request = route.request()
    const command = new URL(request.url()).pathname.split("/").pop()
    const body = request.postDataJSON() as Record<string, unknown>
    if (command === "sync_pull") {
      const table = body.table as keyof typeof tables
      if (Object.hasOwn(tables, table)) {
        const rows = tables[table]
        const since = Number(body.since ?? 0)
        return route.fulfill({
          json: {
            rows: rows.filter((row) => row.updatedAt > since),
            next_since: Math.max(since, ...rows.map((row) => row.updatedAt)),
            deleted_ids: [],
          },
        })
      }
    }
    if (command === "host_admin_lease_issue") {
      expect(body).toMatchObject({ operations: [operation], ttlSeconds: 120 })
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      const { result } = await response.json()
      expect(result.token).toEqual(expect.any(String))
      leases.push(result.token)
      return route.fulfill({ response })
    }
    if (command === operation) {
      calls.push(body)
      if (calls.length === 1) {
        const reason = operation === "agent_task_move" ? "attempt-required" : "transition-denied"
        return route.fulfill({ json: { ok: false, reason } })
      }
      const result =
        operation === "agent_task_move" ? { start: "running" } : { commentId: "host-comment" }
      return route.fulfill({ json: { ok: true, ...result } })
    }
    return route.continue()
  })

  await bootstrapMirroredPhone(page, {})
  const readTask = () => readDexieRow<AgentTask>(page, { table: "agentTasks", key: task.id })
  await expect.poll(readTask).toMatchObject({ title: task.title, comments: [] })
  await page.goto(`/agents?id=${agent.id}&mode=tasks`, { waitUntil: "domcontentloaded" })
  await waitForOnlineBoard(page)
  return { task, agent, leases, calls, readTask, pushReview }
}

test.use({ serviceWorkers: "block" })

test("@critical a paired task keeps a refused instruction and waits for the Host's update", async ({
  page,
}) => {
  const {
    task,
    agent,
    leases,
    calls: comments,
    readTask,
  } = await openPairedTask(page, "agent_task_comment")
  const text = "Include the migration guide"
  await page.getByRole("button", { name: "0 attempts · 0 notes" }).click()
  await page.getByRole("combobox", { name: "What to do with it" }).click()
  await page.getByRole("option", { name: "Keep for the next attempt" }).click()
  const input = page.getByRole("textbox", { name: "Keep for the next attempt" })
  const keep = page.getByRole("button", { name: "Keep", exact: true })
  await input.fill(text)
  await keep.click()
  await expect(page.getByText(/The change was refused on/).first()).toBeVisible()
  await expect(input).toHaveValue(text)
  expect(await readTask()).toMatchObject({ status: "pending", comments: [] })

  await keep.click()
  await expect(input).toHaveValue("")
  expect(leases).toHaveLength(2)
  expect(leases[0]).not.toBe(leases[1])
  expect(comments).toEqual(
    leases.map((adminLease) => ({
      taskId: task.id,
      agentId: agent.id,
      text,
      sendTo: "next",
      adminLease,
    }))
  )
  expect(await readTask()).toMatchObject({ status: "pending", comments: [] })

  task.comments = [
    { id: "host-comment", author: "user", text, sentTo: "next", createdAt: Date.now() },
  ]
  task.updatedAt = Date.now()
  task.revision++
  await page.reload({ waitUntil: "domcontentloaded" })
  await waitForOnlineBoard(page)
  await expect.poll(readTask).toMatchObject({ status: "pending", comments: task.comments })
  await page.getByRole("button", { name: "0 attempts · 1 note" }).click()
  await expect(
    page.getByText(text, { exact: false }).filter({ hasText: "Waits for the next attempt" })
  ).toBeVisible()
  expect(comments).toHaveLength(2)
})

test("@critical a paired review never sends a stale verdict to the next attempt", async ({
  page,
}) => {
  const { task, leases, calls, readTask, pushReview } = await openPairedTask(
    page,
    "agent_task_move"
  )
  const firstId = task.latestAttemptId
  await page.getByRole("button", { name: "Review result" }).click()
  const result = page.getByRole("dialog", { name: task.title })
  await expect(result).toContainText("First draft without sources")
  const rework = result.getByRole("button", { name: "Rework…" })
  await rework.click()
  const reason = result.getByLabel("What has to change?")
  const send = result.getByRole("button", { name: "Send back" })
  await reason.fill("   ")
  await expect(send).toBeDisabled()
  expect(calls).toHaveLength(0)
  await reason.fill("Cite the release notes")
  await send.click()
  await expect(page.getByText(/There is a newer result/).first()).toBeVisible()
  await expect(reason).toHaveValue("Cite the release notes")
  expect(await readTask()).toMatchObject({ status: "review", latestAttemptId: firstId })
  expect(calls).toHaveLength(1)

  pushReview("Second draft with release notes")
  await page.reload({ waitUntil: "domcontentloaded" })
  await waitForOnlineBoard(page)
  await page.getByRole("button", { name: "2 attempts · 0 notes" }).click()
  await page.getByRole("button", { name: "View the result of attempt 1" }).click()
  await expect(result).toContainText("Attempt 2 is newer.")
  await expect(rework).toHaveCount(0)
  await expect(result.getByRole("button", { name: "Accept" })).toHaveCount(0)
  await result.getByRole("button", { name: "Show latest" }).click()
  await expect(result).toContainText("Second draft with release notes")
  await rework.click()
  await expect(reason).toHaveValue("")
  await reason.fill("  Link the source  ")
  await send.click()
  await expect(result).toBeHidden()
  await expect(page.getByText(/Started again on/).first()).toBeVisible()
  expect(leases).toHaveLength(2)
  expect(leases[0]).not.toBe(leases[1])
  const common = {
    agentId: task.agentId,
    taskId: task.id,
    to: "in_progress",
    continuation: "rework",
  }
  expect(calls).toEqual([
    { ...common, adminLease: leases[0], attemptId: firstId, reason: "Cite the release notes" },
    {
      ...common,
      adminLease: leases[1],
      attemptId: task.latestAttemptId,
      reason: "Link the source",
    },
  ])
  expect(await readTask()).toMatchObject({
    status: "review",
    latestAttemptId: task.latestAttemptId,
  })
})
