import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { MobileOutboundJobRow } from "@/lib/db/mobile-outbound-types"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

const mockRewind = jest.fn()
const mockPull = jest.fn(async (_options: unknown) => [])
jest.mock("@/lib/sync/companion-sync", () => ({
  rewindSyncTable: (table: string) => mockRewind(table),
  runSyncDown: (options: unknown) => mockPull(options),
}))

import {
  discardWorkflowHostWrite,
  settleWorkflowHostWrite,
  subscribeWorkflowHostWriteNotices,
  WORKFLOW_WRITE_FOLLOW_UP_MS,
  type WorkflowHostWriteNotice,
} from "./host-write-outcomes"

const dbFixture = createDbTestFixture()
const notices: WorkflowHostWriteNotice[] = []
let unsubscribe: () => void

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.clearAllMocks()
  notices.length = 0
  unsubscribe = subscribeWorkflowHostWriteNotices((notice) => notices.push(notice))
})
afterEach(() => {
  unsubscribe()
  jest.useRealTimers()
})
afterAll(dbFixture.dispose)

const refusal = (message: string) =>
  Object.assign(new Error(message), { code: "workflow_run_rejected" })

it("brings the Host's workflows back after a refusal, once for a burst, then says so", async () => {
  let restored = () => {}
  const restore = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        restored = resolve
      })
  )
  jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] })
  settleWorkflowHostWrite(
    "workflow_update",
    { id: "wf_a" },
    { ok: false, error: refusal("draft_changed: wf_a") },
    restore
  )
  settleWorkflowHostWrite(
    "workflow_delete",
    { id: "wf_b" },
    { ok: false, error: refusal("deletion_scope_changed: wf_b") },
    restore
  )
  expect(restore).not.toHaveBeenCalled()
  jest.advanceTimersByTime(WORKFLOW_WRITE_FOLLOW_UP_MS)
  jest.useRealTimers()
  expect(restore).toHaveBeenCalledTimes(1)
  expect(notices).toEqual([])

  await getDb().workflows.bulkPut([
    { id: "wf_a", name: "Alpha" },
    { id: "wf_b", name: "Beta" },
  ] as WorkflowRow[])
  restored()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(notices).toEqual([
    { workflowId: "wf_a", name: "Alpha", outcome: "save-refused" },
    { workflowId: "wf_b", name: "Beta", outcome: "delete-refused" },
  ])
})

it("names a deleted workflow that left something behind by the row that deletes it", async () => {
  await getDb().mobileOutboundQueue.put({
    id: "row",
    command: "workflow_delete",
    payload: { id: "wf" },
    label: "Digest",
    status: "sending",
  } as unknown as MobileOutboundJobRow)
  settleWorkflowHostWrite(
    "workflow_delete",
    { id: "wf" },
    { ok: true, result: { uncleared: "daemon unavailable" } }
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(notices).toEqual([{ workflowId: "wf", name: "Digest", outcome: "delete-uncleared" }])
})

it("leaves the mirror alone for any other answer", async () => {
  jest.useFakeTimers()
  const restore = jest.fn(async () => undefined)
  const answers: Array<[string, Parameters<typeof settleWorkflowHostWrite>[2]]> = [
    ["workflow_update", { ok: true, result: { workflow: {} } }],
    ["workflow_delete", { ok: true, result: null }],
    ["workflow_update", { ok: false, error: new Error("network") }],
    ["workflow_trigger_manual", { ok: false, error: refusal("draft_changed: wf") }],
    ["workflow_publish", { ok: false, error: refusal("publish_blocked: wf") }],
  ]
  for (const [command, answer] of answers) {
    settleWorkflowHostWrite(command, { id: "wf" }, answer, restore)
  }
  jest.advanceTimersByTime(WORKFLOW_WRITE_FOLLOW_UP_MS)
  expect(restore).not.toHaveBeenCalled()
})

it("shows the Host's workflows again when a queued change of one is discarded", async () => {
  const discard = jest.fn(async () => undefined)
  await discardWorkflowHostWrite({ command: "connector_send" }, discard)
  expect(discard).toHaveBeenCalledTimes(1)
  expect(mockPull).not.toHaveBeenCalled()
  await discardWorkflowHostWrite({ command: "workflow_delete" }, discard)
  expect(mockRewind.mock.calls.flat()).toEqual(["workflows", "workflowDeployments", "skills"])
  expect(mockPull).toHaveBeenCalledWith({ only: ["workflows", "workflowDeployments", "skills"] })
})
