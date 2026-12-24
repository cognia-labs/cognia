/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { getDb } from "@/lib/db/schema"
import { submitHumanInput } from "@/lib/db/workflow-human-input"
import type { WorkflowHumanInputRequest } from "@/types/workflow/human-input"

const mockCall = jest.fn()
const mockSubscribe = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: {
    call: (...args: unknown[]) => mockCall(...args),
    subscribe: (...args: unknown[]) => mockSubscribe(...args),
  },
}))
const mockUpload = jest.fn()
jest.mock("@/lib/companion/attachment-upload-client", () => ({
  uploadSessionAttachment: (...args: unknown[]) => mockUpload(...args),
}))
const mockStore = jest.fn()
jest.mock("@/lib/workflow/apps/human-input-service", () => ({
  storeHumanInputUpload: (...args: unknown[]) => mockStore(...args),
}))

import { localHumanInputSource, pairedHumanInputSource } from "./human-input-source"

const request = (
  id: string,
  over: Partial<WorkflowHumanInputRequest> = {}
): WorkflowHumanInputRequest => ({
  id,
  accountId: "acct",
  waitpointId: id,
  status: "pending",
  runId: "run",
  workflowId: "wf",
  stepId: "ask",
  title: "Release review",
  fields: [{ id: "note", type: "short-text", label: "Note", required: true }],
  actions: [{ id: "send", label: "Send" }],
  assignees: [{ kind: "initiator" }],
  completionPolicy: { mode: "any" },
  createdAt: 1,
  expiresAt: Date.now() + 60_000,
  updatedAt: 1,
  ...over,
})
const file = { name: "a.png", mediaType: "image/png", bytes: new Uint8Array([1]) }

beforeEach(async () => {
  jest.clearAllMocks()
  await getDb().workflowHumanInputRequests.clear()
  await getDb().workflowHumanInputSubmissions.clear()
})

describe("this app's own forms", () => {
  it("are the ones of a run nobody outside started, and those it names this person on", async () => {
    await getDb().workflowHumanInputRequests.bulkPut([
      request("here"),
      request("phone", { initiatorId: "device:phone" }),
      request("named", {
        initiatorId: "device:phone",
        assignees: [{ kind: "member", id: "local-user" }],
      }),
      request("done", { status: "completed" }),
    ])
    const rows = await localHumanInputSource.list()
    expect(rows.map((row) => row.id).sort()).toEqual(["here", "named"])
    expect(rows[0]).not.toHaveProperty("assignees")
  })

  it("take one answer, and stay listed as answered while they wait for others", async () => {
    await getDb().workflowHumanInputRequests.bulkPut([
      request("one"),
      request("many", {
        assignees: [{ kind: "initiator" }, { kind: "member", id: "device:other" }],
        completionPolicy: { mode: "all" },
      }),
    ])
    const answer = { actionId: "send", values: { note: "Ready" } }
    await expect(localHumanInputSource.submit({ requestId: "one", ...answer })).resolves.toEqual({
      ok: true,
      completed: true,
    })
    await expect(localHumanInputSource.submit({ requestId: "many", ...answer })).resolves.toEqual({
      ok: true,
      completed: false,
    })
    await expect(localHumanInputSource.submit({ requestId: "many", ...answer })).resolves.toEqual({
      ok: false,
      reason: "already-submitted",
    })
    await expect(localHumanInputSource.list()).resolves.toEqual([
      expect.objectContaining({ id: "many", responded: true }),
    ])
    expect(await getDb().workflowHumanInputSubmissions.get("one:local-user")).toMatchObject({
      values: { note: "Ready" },
    })
  })

  it("refuse an answer that is not this person's to give, or that lacks a value", async () => {
    await getDb().workflowHumanInputRequests.bulkPut([
      request("here"),
      request("phone", { initiatorId: "device:phone" }),
    ])
    const submit = (requestId: string, values = {}) =>
      localHumanInputSource.submit({ requestId, actionId: "send", values })
    await expect(submit("phone", { note: "x" })).resolves.toMatchObject({ reason: "not-assigned" })
    await expect(submit("here")).resolves.toMatchObject({
      reason: "invalid-values",
      message: expect.stringContaining("note"),
    })
    await expect(submit("gone")).resolves.toEqual({ ok: false, reason: "not-found" })
  })

  it("tell when one comes in and when one is answered elsewhere", async () => {
    const onChange = jest.fn()
    const off = localHumanInputSource.subscribe(onChange)
    const next = async (write: () => Promise<unknown>) => {
      const before = onChange.mock.calls.length
      await write()
      for (let i = 0; i < 200 && onChange.mock.calls.length === before; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10))
      expect(onChange.mock.calls.length).toBeGreaterThan(before)
    }
    await next(async () => {})
    await next(() => getDb().workflowHumanInputRequests.put(request("here")))
    await next(() =>
      submitHumanInput({
        requestId: "here",
        actor: { id: "local-user", isInitiator: true },
        actionId: "send",
        values: { note: "Ready" },
      })
    )
    off()
  })

  it("keep a file as this person's, for a form that still waits", async () => {
    const waiting = request("here")
    await getDb().workflowHumanInputRequests.bulkPut([
      waiting,
      request("done", { status: "completed" }),
    ])
    mockStore.mockResolvedValue({ ref: "cognia-human-input-file:hif_1" })
    await expect(localHumanInputSource.upload("here", "proof", file)).resolves.toBe(
      "cognia-human-input-file:hif_1"
    )
    expect(mockStore).toHaveBeenCalledWith({
      request: waiting,
      responderId: "local-user",
      fieldId: "proof",
      name: "a.png",
      declaredMediaType: "image/png",
      bytes: file.bytes,
    })
    await expect(localHumanInputSource.upload("done", "proof", file)).rejects.toThrow()
  })
})

describe("the paired Host's forms", () => {
  it("are read and answered there", async () => {
    mockCall.mockResolvedValueOnce({ requests: [{ id: "h" }] })
    await expect(pairedHumanInputSource.list()).resolves.toEqual([{ id: "h" }])
    const answer = { requestId: "h", actionId: "send", values: {} }
    mockCall.mockResolvedValueOnce({ ok: true, completed: true })
    await expect(pairedHumanInputSource.submit(answer)).resolves.toEqual({
      ok: true,
      completed: true,
    })
    expect(mockCall).toHaveBeenLastCalledWith("workflow_human_input_submit", answer)
    mockUpload.mockResolvedValue({ ref: "cognia-upload:1" })
    await expect(pairedHumanInputSource.upload("h", "proof", file)).resolves.toBe("cognia-upload:1")
    expect(mockUpload).toHaveBeenCalledWith("human-input:h", file)
  })

  it("are unknown, not empty, when the Host gives no list", async () => {
    mockCall.mockResolvedValueOnce(null)
    await expect(pairedHumanInputSource.list()).rejects.toThrow()
    mockCall.mockResolvedValueOnce(null)
    await expect(
      pairedHumanInputSource.submit({ requestId: "h", actionId: "send", values: {} })
    ).resolves.toEqual({ ok: false })
  })

  it("follow the Host's announcements until they are let go", () => {
    const off = jest.fn()
    mockSubscribe.mockReturnValue(off)
    const onChange = jest.fn()
    pairedHumanInputSource.subscribe(onChange)()
    expect(mockSubscribe.mock.calls).toEqual([
      ["workflow://human-input-request", onChange],
      ["workflow://human-input-resolved", onChange],
    ])
    expect(off).toHaveBeenCalledTimes(2)
  })
})
