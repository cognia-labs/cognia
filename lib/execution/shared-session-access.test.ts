/** @jest-environment node */
const mockPorts = new Map<string, unknown>()
const mockLoadPort = jest.fn(async (id: string) => mockPorts.get(id) ?? null)
jest.mock("@/lib/modules/ports", () => ({
  loadPort: (id: string) => mockLoadPort(id),
}))

import type { SharedSessionAccessPort } from "@/types/modules/ports/shared-session-access"
import {
  assertLocalMutationAllowed,
  assertSharedSessionRead,
  finishSharedSessionRun,
  readSharedRunRequester,
} from "./shared-session-access"

const local = {}
const shared = {
  collaboration: {
    orgId: "org-1",
    workspaceId: "ws-1",
    sessionId: "remote-1",
    policyRevision: 1,
    syncCursor: 0,
  },
}

function provider() {
  return {
    assertRead: jest.fn(async (..._args: Parameters<SharedSessionAccessPort["assertRead"]>) => {}),
    assertLocalMutation: jest.fn(
      async (..._args: Parameters<SharedSessionAccessPort["assertLocalMutation"]>) => {}
    ),
    runRequester: jest.fn(
      async (..._args: Parameters<SharedSessionAccessPort["runRequester"]>) =>
        "member-1" as string | undefined
    ),
    finishRun: jest.fn(async (..._args: Parameters<SharedSessionAccessPort["finishRun"]>) => {}),
  } satisfies SharedSessionAccessPort
}

beforeEach(() => {
  mockPorts.clear()
  mockLoadPort.mockClear()
})

describe("shared-session-access reader with the collab module", () => {
  it("asks the port to check a shared conversation's read and passes its refusal on", async () => {
    const port = provider()
    mockPorts.set("shared-session-access", port)
    await expect(assertSharedSessionRead(shared)).resolves.toBeUndefined()
    expect(port.assertRead).toHaveBeenCalledWith(shared)

    port.assertRead.mockRejectedValueOnce(new Error("SESSION_NOT_FOUND"))
    await expect(assertSharedSessionRead(shared)).rejects.toThrow("SESSION_NOT_FOUND")
  })

  it("asks the port before a local change to a shared conversation", async () => {
    const port = provider()
    mockPorts.set("shared-session-access", port)
    await assertLocalMutationAllowed(shared, "message.correctOwn")
    expect(port.assertLocalMutation).toHaveBeenCalledWith(shared, "message.correctOwn")
  })

  it("reads who a live shared run serves and ends it through the port", async () => {
    const port = provider()
    mockPorts.set("shared-session-access", port)
    await expect(readSharedRunRequester("local-1")).resolves.toBe("member-1")
    await finishSharedSessionRun("local-1", "completed")
    expect(port.runRequester).toHaveBeenCalledWith("local-1")
    expect(port.finishRun).toHaveBeenCalledWith("local-1", "completed")
  })

  it("answers a local conversation itself, without loading the port", async () => {
    mockPorts.set("shared-session-access", provider())
    await expect(assertSharedSessionRead(local)).resolves.toBeUndefined()
    await expect(assertLocalMutationAllowed(local, "session.post")).resolves.toBeUndefined()
    expect(mockLoadPort).not.toHaveBeenCalled()
  })
})

describe("shared-session-access reader with no collab module", () => {
  it("refuses every read of a shared conversation", async () => {
    await expect(assertSharedSessionRead(shared)).rejects.toThrow("SESSION_NOT_FOUND")
  })

  it("refuses every local change to a shared conversation", async () => {
    for (const action of ["session.post", "message.correctOwn", "message.redactOwn"] as const)
      await expect(assertLocalMutationAllowed(shared, action)).rejects.toThrow(
        "SHARED_SESSION_SERVER_REQUIRED"
      )
  })

  it("still lets a local conversation through", async () => {
    await expect(assertSharedSessionRead(local)).resolves.toBeUndefined()
    await expect(assertLocalMutationAllowed(local, "session.post")).resolves.toBeUndefined()
  })

  it("has no live shared run to name or end", async () => {
    await expect(readSharedRunRequester("local-1")).resolves.toBeUndefined()
    await expect(finishSharedSessionRun("local-1", "failed")).resolves.toBeUndefined()
  })
})
