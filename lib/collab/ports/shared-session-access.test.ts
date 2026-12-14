/** @jest-environment node */
const assertSharedSessionRead = jest.fn(async (_session: unknown) => undefined)
const assertLocalMutationAllowed = jest.fn((_session: unknown, _action: unknown) => undefined)
const getSharedRunRequester = jest.fn((_id: string): string | undefined => "member-1")
const finishSharedSessionRun = jest.fn(async (_id: string, _status: unknown) => undefined)

jest.mock("../shared-session-access", () => ({
  assertSharedSessionRead: (session: unknown) => assertSharedSessionRead(session),
  assertLocalMutationAllowed: (session: unknown, action: unknown) =>
    assertLocalMutationAllowed(session, action),
}))
jest.mock("../shared-run-coordinator", () => ({
  getSharedRunRequester: (id: string) => getSharedRunRequester(id),
  finishSharedSessionRun: (id: string, status: unknown) => finishSharedSessionRun(id, status),
}))

import { port } from "./shared-session-access"

const shared = {
  collaboration: {
    orgId: "org-1",
    workspaceId: "ws-1",
    sessionId: "remote-1",
    policyRevision: 1,
    syncCursor: 0,
  },
}

beforeEach(() => jest.clearAllMocks())

describe("shared-session-access port", () => {
  it("answers a read with the membership check, and rejects as it rejects", async () => {
    await expect(port.assertRead(shared)).resolves.toBeUndefined()
    expect(assertSharedSessionRead).toHaveBeenCalledWith(shared)

    assertSharedSessionRead.mockRejectedValueOnce(new Error("SESSION_NOT_FOUND"))
    await expect(port.assertRead(shared)).rejects.toThrow("SESSION_NOT_FOUND")
  })

  it("refuses a local change to a shared conversation as the collab guard refuses it", async () => {
    await expect(port.assertLocalMutation(shared, "session.post")).resolves.toBeUndefined()
    expect(assertLocalMutationAllowed).toHaveBeenCalledWith(shared, "session.post")

    assertLocalMutationAllowed.mockImplementationOnce(() => {
      throw new Error("SHARED_SESSION_SERVER_REQUIRED")
    })
    await expect(port.assertLocalMutation(shared, "message.redactOwn")).rejects.toThrow(
      "SHARED_SESSION_SERVER_REQUIRED"
    )
  })

  it("names the member a live shared run serves, from the run coordinator", async () => {
    await expect(port.runRequester("local-1")).resolves.toBe("member-1")
    expect(getSharedRunRequester).toHaveBeenCalledWith("local-1")

    getSharedRunRequester.mockReturnValueOnce(undefined)
    await expect(port.runRequester("local-2")).resolves.toBeUndefined()
  })

  it("ends a live shared run through the run coordinator", async () => {
    await port.finishRun("local-1", "cancelled")
    expect(finishSharedSessionRun).toHaveBeenCalledWith("local-1", "cancelled")
  })
})
