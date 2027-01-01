import type { ThreadTruncation } from "@/lib/db/messages"

const deleteMessage = jest.fn<Promise<void>, [string, string]>()
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  deleteMessage: (...args: [string, string]) => deleteMessage(...args),
}))
const plan = { ids: ["u2", "a2", "a3"], visibleIds: ["u2", "a3"], otherVersionRemains: false }
const db = {
  deleteStoredMessage: jest.fn(),
  deleteStoredMessages: jest.fn(async (_session: string, ids: string[]) => ids),
  readThreadTruncation: jest.fn(async (): Promise<typeof plan | null> => plan),
  truncateThread: jest.fn(async (): Promise<ThreadTruncation> => ({
    status: "deleted",
    ids: plan.ids,
  })),
}
jest.mock("@/lib/db/messages", () => ({
  deleteStoredMessage: (...args: []) => db.deleteStoredMessage(...args),
  deleteStoredMessages: (...args: [string, string[]]) => db.deleteStoredMessages(...args),
  readThreadTruncation: (...args: []) => db.readThreadTruncation(...args),
  truncateThread: (...args: []) => db.truncateThread(...args),
}))
let paired = true
jest.mock("@/lib/workspace/project-writes", () => ({ isPairedWorkspaceClient: () => paired }))

import { deleteOneMessage, deleteThreadFrom } from "./delete-messages"

const input = { sessionId: "s", anchorId: "u2", picks: {}, reviewedIds: plan.ids }
const coded = (code: string) => Object.assign(new Error(code), { code })

beforeEach(() => {
  jest.clearAllMocks()
  deleteMessage.mockReset().mockResolvedValue(undefined)
  paired = true
})

describe("deleteThreadFrom", () => {
  it("deletes on this device alone when the conversation is its own", async () => {
    paired = false
    await expect(deleteThreadFrom(input)).resolves.toMatchObject({ status: "deleted" })
    expect(db.truncateThread).toHaveBeenCalledWith("s", "u2", {}, plan.ids)
    expect(deleteMessage).not.toHaveBeenCalled()
  })

  it("asks the Host newest first, then deletes the same rows here", async () => {
    await expect(deleteThreadFrom(input)).resolves.toMatchObject({ status: "deleted" })
    expect(deleteMessage.mock.calls.map(([, id]) => id)).toEqual(["a3", "a2", "u2"])
    expect(db.deleteStoredMessages.mock.calls[0][1].toSorted()).toEqual(plan.ids.toSorted())
  })

  it("stops where the Host stops, and reports exactly what went", async () => {
    deleteMessage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"))
    await expect(deleteThreadFrom(input)).resolves.toMatchObject({
      status: "partial",
      ids: ["a3"],
      left: 2,
    })
    expect(deleteMessage).toHaveBeenCalledTimes(2)
    expect(db.deleteStoredMessages).toHaveBeenCalledWith("s", ["a3"])
  })

  it("counts a row the Host no longer has as deleted", async () => {
    deleteMessage.mockRejectedValueOnce(coded("SESSION_NOT_FOUND"))
    await expect(deleteThreadFrom(input)).resolves.toMatchObject({ status: "deleted" })
  })

  it("asks the Host nothing when the thread is not the one reviewed", async () => {
    await expect(deleteThreadFrom({ ...input, reviewedIds: ["a3"] })).resolves.toEqual({
      status: "changed",
      plan,
    })
    db.readThreadTruncation.mockResolvedValueOnce(null)
    await expect(deleteThreadFrom(input)).resolves.toEqual({ status: "missing" })
    expect(deleteMessage).not.toHaveBeenCalled()
  })
})

describe("deleteOneMessage", () => {
  it("keeps the message here when the Host did not delete it", async () => {
    deleteMessage.mockRejectedValueOnce(new Error("offline"))
    await expect(deleteOneMessage("s", "a3")).rejects.toThrow("offline")
    expect(db.deleteStoredMessage).not.toHaveBeenCalled()
  })

  it("reports a failed local delete instead of a success", async () => {
    db.deleteStoredMessage.mockRejectedValueOnce(new Error("disk full"))
    await expect(deleteOneMessage("s", "a3")).rejects.toThrow("disk full")
  })

  it("resolves everything that went with the message", async () => {
    db.deleteStoredMessage.mockResolvedValueOnce({ ids: ["u2", "a2"], adopt: [] })
    await expect(deleteOneMessage("s", "u2")).resolves.toEqual({ ids: ["u2", "a2"], adopt: [] })
    db.deleteStoredMessage.mockResolvedValueOnce(null)
    await expect(deleteOneMessage("s", "gone")).resolves.toEqual({ ids: ["gone"], adopt: [] })
  })
})
