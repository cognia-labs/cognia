const mockActiveRoot = jest.fn<string | undefined, []>(() => "/open/project")
jest.mock("@/lib/plugin/api/workspace-root", () => ({
  getActiveWorkspaceRoot: () => mockActiveRoot(),
}))

const mockActiveRef = jest.fn<string | undefined, [string]>(() => undefined)
const mockPlacedRoot = jest.fn<string | undefined, [string, string]>(() => undefined)
jest.mock("@/lib/sandbox/session-runtime", () => ({
  sandboxSessionRuntime: {
    activeRefForSession: (sessionId: string) => mockActiveRef(sessionId),
    localPreviewRoot: (sessionId: string, ref: string) => mockPlacedRoot(sessionId, ref),
  },
}))

const mockSessionCwd = jest.fn<Promise<string | undefined>, [string]>(async () => undefined)
jest.mock("@/lib/workspace/session-cwd", () => ({
  resolveSessionCwd: (sessionId: string) => mockSessionCwd(sessionId),
}))

import {
  captureInvocationRoot,
  invocationSessionId,
  invocationExecutionRunId,
  openInvocationRoot,
  resolveInvocationRoot,
} from "./invocation-root"

beforeEach(() => {
  mockActiveRoot.mockReset().mockReturnValue("/open/project")
  mockActiveRef.mockReset().mockReturnValue(undefined)
  mockPlacedRoot.mockReset().mockReturnValue(undefined)
  mockSessionCwd.mockReset().mockResolvedValue(undefined)
})

describe("captureInvocationRoot", () => {
  it("reads the open workspace when the call is made, not when it is asked", async () => {
    const root = captureInvocationRoot({})
    mockActiveRoot.mockReturnValue("/another/project")
    await expect(root()).resolves.toBe("/open/project")
    await expect(root()).resolves.toBe("/open/project")
  })

  it("answers the directory the conversation's current turn was placed in", async () => {
    mockActiveRef.mockReturnValue("sandbox-runtime:1")
    mockPlacedRoot.mockReturnValue("/worktrees/feature/apps/mobile")
    const root = captureInvocationRoot({ sessionId: "s1" })
    await expect(root()).resolves.toBe("/worktrees/feature/apps/mobile")
    expect(mockPlacedRoot).toHaveBeenCalledWith("s1", "sandbox-runtime:1")
    expect(mockSessionCwd).not.toHaveBeenCalled()
  })

  it("falls back to the conversation's own directory and answers it once per call", async () => {
    mockSessionCwd.mockResolvedValueOnce("/worktrees/feature").mockResolvedValue("/rebound")
    const root = captureInvocationRoot({ sessionId: "s1" })
    await expect(root()).resolves.toBe("/worktrees/feature")
    await expect(root()).resolves.toBe("/worktrees/feature")
    await expect(captureInvocationRoot({ sessionId: "s1" })()).resolves.toBe("/rebound")
  })

  it("gives a click in a conversation's panel that conversation's directory", async () => {
    mockSessionCwd.mockImplementation(async (sessionId) => `/work/${sessionId}`)
    const origin = { surfaceSessionId: "s1" }
    const root = captureInvocationRoot(origin)
    await expect(root()).resolves.toBe("/work/s1")
    const close = openInvocationRoot("call-1", root, origin)
    expect(invocationSessionId("call-1")).toBe("s1")
    close()
    await expect(captureInvocationRoot({ sessionId: "s2", ...origin })()).resolves.toBe("/work/s2")
  })

  it("never lends a conversation without a directory the workspace on screen", async () => {
    await expect(captureInvocationRoot({ sessionId: "ssh" })()).resolves.toBeUndefined()
    expect(mockActiveRoot).not.toHaveBeenCalled()
  })

  it("takes the caller's directory over the conversation, including none at all", async () => {
    mockSessionCwd.mockResolvedValue("/session")
    await expect(captureInvocationRoot({ workspaceRoot: "/run", sessionId: "s1" })()).resolves.toBe(
      "/run"
    )
    await expect(captureInvocationRoot({ workspaceRoot: null })()).resolves.toBeUndefined()
  })

  it("shares the open call's directory with a nested call of the same run only", async () => {
    const close = openInvocationRoot("outer", async () => "/run/workspace", {
      executionRunId: "run-1",
    })
    await expect(captureInvocationRoot({ executionRunId: "run-1" })()).resolves.toBe(
      "/run/workspace"
    )
    await expect(captureInvocationRoot({ executionRunId: "run-2" })()).resolves.toBe(
      "/open/project"
    )
    await expect(captureInvocationRoot({ executionRunId: "" })()).resolves.toBe("/open/project")
    close()
    await expect(captureInvocationRoot({ executionRunId: "run-1" })()).resolves.toBe(
      "/open/project"
    )
  })
})

describe("resolveInvocationRoot", () => {
  it("answers only while the invocation is open", async () => {
    const close = openInvocationRoot("call", async () => "/work")
    await expect(resolveInvocationRoot("call")).resolves.toBe("/work")
    close()
    await expect(resolveInvocationRoot("call")).resolves.toBeUndefined()
    await expect(resolveInvocationRoot("never-opened")).resolves.toBeUndefined()
    await expect(resolveInvocationRoot(undefined)).resolves.toBeUndefined()
  })

  it("names the conversation of a call only while it is open", () => {
    const close = openInvocationRoot("call", async () => "/work", { sessionId: "s1" })
    expect(invocationSessionId("call")).toBe("s1")
    close()
    expect(invocationSessionId("call")).toBeUndefined()
    expect(invocationSessionId(undefined)).toBeUndefined()
  })
})

it("names the run of a call that is open", () => {
  const close = openInvocationRoot("in-run", async () => undefined, { executionRunId: "run-1" })
  const closeBare = openInvocationRoot("bare", async () => undefined)
  expect(invocationExecutionRunId("in-run")).toBe("run-1")
  for (const id of ["bare", "unknown", undefined])
    expect(invocationExecutionRunId(id)).toBeUndefined()
  close()
  closeBare()
  expect(invocationExecutionRunId("in-run")).toBeUndefined()
})
