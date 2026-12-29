const mockContext = jest.fn<unknown, []>(() => undefined)
jest.mock("@/lib/plugin/core/invocation-identity", () => ({
  pluginExecutionContext: () => mockContext(),
}))
const mockSessionRoot = jest.fn<Promise<string | undefined>, [string]>()
const mockInvocationRoot = jest.fn<Promise<string | undefined>, [string | undefined]>()
const mockInvocationSession = jest.fn<string | undefined, [string | undefined]>()
jest.mock("@/lib/plugin/core/invocation-root", () => ({
  resolveSessionRoot: (id: string) => mockSessionRoot(id),
  resolveInvocationRoot: (id?: string) => mockInvocationRoot(id),
  invocationSessionId: (id?: string) => mockInvocationSession(id),
}))
const mockRef = jest.fn<string | undefined, [string]>()
const mockHostRoot = jest.fn<string | null | undefined, [string]>()
jest.mock("@/lib/sandbox/session-runtime", () => ({
  sandboxSessionRuntime: {
    activeRefForSession: (id: string) => mockRef(id),
    desktopFileOcrRoot: (ref: string) => mockHostRoot(ref),
  },
}))
const mockSession = jest.fn<Promise<unknown>, [string]>()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => mockSession(id) }))
const mockCharacter = jest.fn<Promise<unknown>, [string]>()
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => mockCharacter(id),
}))
const mockSettings = jest.fn<Promise<unknown>, []>()
jest.mock("@/lib/db/settings", () => ({ getSettings: () => mockSettings() }))
const mockRemote = jest.fn(() => false)
jest.mock("@/lib/tauri/transport-routing", () => ({ isRemoteHostActive: () => mockRemote() }))
const mockOpenRoots = jest.fn<Promise<string[]>, []>()
jest.mock("@/lib/plugin/api/workspace-api", () => ({ openWorkspaceRoots: () => mockOpenRoots() }))

const mockRecords = jest.fn<Promise<PersistentProcessRecord[]>, [string]>(async () => [])
jest.mock("./client", () => ({
  ...jest.requireActual("./client"),
  listNativePersistentProcesses: (pluginId: string) => mockRecords(pluginId),
}))

const mockStat = jest.fn<Promise<{ exists: boolean; isDir: boolean }>, [string, string]>()
jest.mock("@/lib/files/workspace-fs", () => ({
  statWorkspaceFile: (root: string, path: string) => mockStat(root, path),
}))

import { forgetIssuedRoots, noteIssuedRoot } from "@/lib/plugin/workspace/issued-roots"
import {
  captureStartOrigin,
  conversationDirectory,
  conversationOfStart,
  resolveStartPlace,
  resolveStartRoot as resolveOrigin,
  sessionRunsHere,
} from "./place"
import type { PersistentProcessRecord } from "./client"
import { processRecord } from "./test-record"

const resolveStartRoot = (pluginId: string, options: Parameters<typeof captureStartOrigin>[1]) =>
  resolveOrigin(pluginId, captureStartOrigin(pluginId, options))

beforeEach(() => {
  mockContext.mockReset().mockReturnValue(undefined)
  mockSessionRoot.mockReset().mockResolvedValue("/session")
  mockInvocationRoot.mockReset().mockResolvedValue(undefined)
  mockInvocationSession.mockReset().mockReturnValue(undefined)
  mockRef.mockReset().mockReturnValue(undefined)
  mockHostRoot.mockReset()
  mockSession.mockReset().mockResolvedValue({ id: "s1" })
  mockCharacter.mockReset().mockResolvedValue(undefined)
  mockSettings.mockReset().mockResolvedValue({})
  mockRemote.mockReset().mockReturnValue(false)
  mockOpenRoots.mockReset().mockResolvedValue(["/project"])
  mockRecords.mockReset().mockResolvedValue([])
  mockStat.mockReset().mockResolvedValue({ exists: true, isDir: true })
  forgetIssuedRoots("demo")
})

describe("sessionRunsHere", () => {
  it("believes the placement of the turn that runs", async () => {
    mockRef.mockReturnValue("ref")
    mockHostRoot.mockReturnValue("/session")
    await expect(sessionRunsHere("s1")).resolves.toBe(true)
    mockHostRoot.mockReturnValue(null)
    await expect(sessionRunsHere("s1")).resolves.toBe(false)
    expect(mockSession).not.toHaveBeenCalled()
  })

  it("reads what the next turn would get when none runs", async () => {
    await expect(sessionRunsHere("s1")).resolves.toBe(true)
    mockSettings.mockResolvedValue({ sandboxDefaultEnabled: true })
    await expect(sessionRunsHere("s1")).resolves.toBe(false)
    mockSession.mockResolvedValue({ id: "s1", characterId: "c" })
    mockCharacter.mockResolvedValue({ sandboxEnabled: false })
    await expect(sessionRunsHere("s1")).resolves.toBe(true)
  })

  it("knows a conversation on another machine, and one that does not exist", async () => {
    mockSession.mockResolvedValue({
      id: "s1",
      executionContext: { workspaceBinding: { kind: "ssh" } },
    })
    await expect(sessionRunsHere("s1")).resolves.toBe(false)
    mockSession.mockResolvedValue(undefined)
    await expect(sessionRunsHere("s1")).resolves.toBe(false)
  })
})

it("knows no directory here for a conversation that works elsewhere", async () => {
  await expect(conversationDirectory("s1")).resolves.toBe("/session")
  mockSettings.mockResolvedValue({ sandboxDefaultEnabled: true })
  await expect(conversationDirectory("s1")).resolves.toBeUndefined()
})

describe("resolveStartRoot", () => {
  it("takes the directory of the tool call, named or running alone", async () => {
    mockInvocationRoot.mockImplementation(async (id) => (id === "call" ? "/of/call" : undefined))
    await expect(resolveStartRoot("demo", { invocationId: "call" })).resolves.toBe("/of/call")
    mockContext.mockReturnValue({ invocationId: "call" })
    await expect(resolveStartRoot("demo", {})).resolves.toBe("/of/call")
  })

  it("never falls back to the project on screen", async () => {
    await expect(resolveStartRoot("demo", {})).rejects.toMatchObject({
      reason: "directory_outside_workspace",
    })
    expect(mockOpenRoots).not.toHaveBeenCalled()
  })

  it("takes a conversation's directory, and refuses one without any", async () => {
    await expect(resolveStartRoot("demo", { workspace: { sessionId: "s1" } })).resolves.toBe(
      "/session"
    )
    mockSessionRoot.mockResolvedValue(undefined)
    await expect(
      resolveStartRoot("demo", { workspace: { sessionId: "s1" } })
    ).rejects.toMatchObject({ reason: "directory_outside_workspace" })
  })

  it("refuses for a sandboxed conversation, also when the plugin names another directory", async () => {
    mockRef.mockReturnValue("ref")
    mockHostRoot.mockReturnValue(null)
    mockInvocationSession.mockReturnValue("s1")
    mockInvocationRoot.mockResolvedValue("/of/call")
    for (const options of [
      { workspace: { sessionId: "s1" } },
      { invocationId: "call" },
      { invocationId: "call", workspace: { root: "/project" } },
    ]) {
      await expect(resolveStartRoot("demo", options)).rejects.toMatchObject({
        reason: "sandboxed_session",
      })
    }
  })

  it("refuses while this app drives another machine", async () => {
    mockRemote.mockReturnValue(true)
    await expect(
      resolveStartRoot("demo", { workspace: { sessionId: "s1" } })
    ).rejects.toMatchObject({ reason: "sandboxed_session" })
  })

  it("believes only a root that the Host knows", async () => {
    const start = (root: string) => resolveStartRoot("demo", { workspace: { root } })
    await expect(start("/project/apps/web")).resolves.toBe("/project/apps/web")
    for (const root of ["/etc", "/project-other", "/project/../etc", ""]) {
      await expect(start(root)).rejects.toMatchObject({ reason: "directory_outside_workspace" })
    }
    await expect(start("/cache/clone")).rejects.toThrow("/cache/clone")
    noteIssuedRoot("demo", { root: "/cache/clone", origin: "clone" })
    await expect(start("/cache/clone")).resolves.toBe("/cache/clone")
  })

  it("follows a folder in a workspace to where it really is", async () => {
    const place = (root: string) =>
      resolveStartPlace("demo", captureStartOrigin("demo", { workspace: { root } }))
    mockOpenRoots.mockResolvedValue(["/project/apps", "/project"])
    await expect(place("/project/apps/web")).resolves.toEqual({
      root: "/project/apps/web",
      workspace: "/project",
    })
    expect(mockStat).toHaveBeenCalledWith("/project", "apps/web")

    // The Host refuses to look at a link that leads out, and reports others as links.
    for (const answer of [
      Promise.reject(new Error("path escapes workspace")),
      Promise.resolve({ exists: true, isDir: false }),
      Promise.resolve({ exists: false, isDir: false }),
    ]) {
      mockStat.mockReturnValueOnce(answer)
      await expect(place("/project/link")).rejects.toMatchObject({
        reason: "directory_outside_workspace",
      })
    }

    // A directory that the Host gave out itself is taken as it is.
    mockStat.mockClear()
    noteIssuedRoot("demo", { root: "/project/link", origin: "clone" })
    await expect(place("/project/link/")).resolves.toEqual({
      root: "/project/link/",
      workspace: "/project/link/",
    })
    expect(mockStat).not.toHaveBeenCalled()
  })

  it("lets a plugin start again where a process of its own ran", async () => {
    // A snapshot carries the root, and the Host may have been restarted since.
    mockRecords.mockImplementation(async (pluginId) =>
      pluginId === "demo"
        ? [
            processRecord({ scope: "workspace", root: "/conversation" }),
            processRecord({ instanceId: "store", scope: "app", root: "/data/store" }),
          ]
        : []
    )
    const start = (pluginId: string, root: string) =>
      resolveStartRoot(pluginId, { workspace: { root } })
    await expect(start("demo", "/conversation")).resolves.toBe("/conversation")
    for (const [pluginId, root] of [
      ["demo", "/data/store"],
      ["other", "/conversation"],
    ])
      await expect(start(pluginId, root)).rejects.toMatchObject({
        reason: "directory_outside_workspace",
      })
  })
})

describe("the origin of a start", () => {
  it("is the call that runs when it is asked for", () => {
    mockInvocationSession.mockImplementation((id) => (id === "call-1" ? "s1" : undefined))
    mockContext.mockReturnValue({ invocationId: "call-1" })
    const origin = captureStartOrigin("demo", {})
    mockContext.mockReturnValue({ invocationId: "call-2" })
    expect(origin.invocationId).toBe("call-1")
    expect(conversationOfStart(origin)).toBe("s1")
    expect(conversationOfStart(captureStartOrigin("demo", {}))).toBeUndefined()
  })

  it("is the conversation that the plugin names", () => {
    const workspace = { sessionId: "s2" }
    expect(conversationOfStart(captureStartOrigin("demo", { workspace }))).toBe("s2")
    expect(
      conversationOfStart(captureStartOrigin("demo", { workspace: { root: "/r" } }))
    ).toBeUndefined()
  })
})
