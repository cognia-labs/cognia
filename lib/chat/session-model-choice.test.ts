import type { ChatSession } from "@cognia/agent-config-types"

const rows = new Map<string, Partial<ChatSession>>()
jest.mock("@/lib/db/sessions", () => ({
  getSession: jest.fn(async (id: string) => rows.get(id)),
  updateSession: jest.fn(async (id: string, patch: Partial<ChatSession>) => {
    rows.set(id, { ...rows.get(id), ...patch })
  }),
}))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: jest.fn(async () => null),
  awaitHostStateIntentSettlement: jest.fn(async () => ({ outcome: "applied" })),
  watchHostStateIntentSettlement: jest.fn(),
}))

import {
  awaitHostStateIntentSettlement,
  enqueueHostStateIntentIfAvailable,
  watchHostStateIntentSettlement,
  type HostStateIntentSettlement,
} from "@/lib/db/mobile-outbound-queue"
import { updateSession } from "@/lib/db/sessions"
import { waitForModelSelection } from "./model-selection"
import { chooseSessionModel, writeSessionModel } from "./session-model-choice"

const enqueue = jest.mocked(enqueueHostStateIntentIfAvailable)
const settlement = jest.mocked(awaitHostStateIntentSettlement)
const watch = jest.mocked(watchHostStateIntentSettlement)

const BEFORE = { model: "old", providerOverride: "openai", accountId: "acct" }
const PICK = { model: "new", providerOverride: "anthropic", accountId: undefined }

beforeEach(() => {
  jest.clearAllMocks()
  rows.clear()
  rows.set("s", { id: "s", title: "t", ...BEFORE })
  enqueue.mockResolvedValue(null)
  settlement.mockResolvedValue({ outcome: "applied" })
})

const queued = () => enqueue.mockResolvedValue({ id: "job" } as never)

it("writes this device's row when no Host holds the conversation", async () => {
  await expect(writeSessionModel("s", PICK)).resolves.toBe(false)
  expect(rows.get("s")).toMatchObject(PICK)
  expect(settlement).not.toHaveBeenCalled()
})

it("sends the pick to the Host and writes the row before the Host answers", async () => {
  queued()
  let answer!: (value: HostStateIntentSettlement) => void
  settlement.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  const saved = chooseSessionModel("s", PICK)
  let sendMayStart = false
  void waitForModelSelection("s").then(() => {
    sendMayStart = true
  })
  await new Promise((resolve) => setTimeout(resolve))
  expect(enqueue).toHaveBeenCalledWith({
    sessionId: "s",
    action: { kind: "session.model", provider: "anthropic", model: "new" },
  })
  expect(rows.get("s")).toMatchObject({ model: "new", providerOverride: "anthropic" })
  expect(sendMayStart).toBe(false)
  answer({ outcome: "applied" })
  await saved
  await waitForModelSelection("s")
  expect(rows.get("s")).toMatchObject(PICK)
})

it("keeps the row's provider when the patch does not name one", async () => {
  queued()
  await writeSessionModel("s", { model: "other" })
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      action: { kind: "session.model", provider: "openai", model: "other" },
    })
  )
  expect(rows.get("s")).toMatchObject({ ...BEFORE, model: "other" })
})

it("unpins with nulls on the wire", async () => {
  queued()
  await writeSessionModel("s", {
    model: undefined,
    providerOverride: undefined,
    accountId: undefined,
  })
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ action: { kind: "session.model", provider: null, model: null } })
  )
})

it("writes nothing when the intent cannot be queued", async () => {
  enqueue.mockRejectedValue(new Error("host_state_outbox_full"))
  await expect(chooseSessionModel("s", PICK)).rejects.toThrow("host_state_outbox_full")
  expect(updateSession).not.toHaveBeenCalled()
})

it("puts the row back and rejects when the Host refuses", async () => {
  queued()
  settlement.mockResolvedValue({ outcome: "rejected", code: "session_locked" })
  await expect(chooseSessionModel("s", PICK)).rejects.toThrow("session_locked")
  expect(rows.get("s")).toMatchObject({ title: "t", ...BEFORE })
})

it("follows a slow answer and undoes a late refusal", async () => {
  queued()
  settlement.mockResolvedValue({ outcome: "pending" })
  await chooseSessionModel("s", PICK)
  expect(rows.get("s")).toMatchObject(PICK)
  watch.mock.calls[0][1]({ outcome: "rejected", code: "late" })
  await new Promise((resolve) => setTimeout(resolve))
  expect(rows.get("s")).toMatchObject(BEFORE)
})

it("leaves a newer pick alone when an older one is refused late", async () => {
  queued()
  settlement.mockResolvedValue({ outcome: "pending" })
  await chooseSessionModel("s", PICK)
  rows.set("s", { ...rows.get("s"), model: "newest" })
  watch.mock.calls[0][1]({ outcome: "rejected", code: "late" })
  await new Promise((resolve) => setTimeout(resolve))
  expect(rows.get("s")).toMatchObject({ model: "newest", providerOverride: "anthropic" })
})
