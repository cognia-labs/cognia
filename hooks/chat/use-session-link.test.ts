/** @jest-environment jsdom */

import { renderHook, waitFor } from "@testing-library/react"

import type { SessionLinkLookup } from "@/lib/chat/message-permalink"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"

import { parseSessionLink, useSessionLink } from "./use-session-link"

const mockReveal = jest.fn(async (..._args: unknown[]) => true)
// `next-intl` is stubbed here without the translator `lib/` code creates.
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("@/lib/slash-commands/actions/side-chat", () => ({
  revealSideChat: (...args: unknown[]) => mockReveal(...args),
}))

describe("parseSessionLink", () => {
  it("reads a session-only link and leaves permalinks to their own consumer", () => {
    expect(parseSessionLink(new URLSearchParams("session=s1"))).toBe("s1")
    expect(parseSessionLink(new URLSearchParams("session=s1&message=m1"))).toBeNull()
    expect(parseSessionLink(new URLSearchParams("session=%20"))).toBeNull()
    expect(parseSessionLink(new URLSearchParams(""))).toBeNull()
    expect(parseSessionLink(null)).toBeNull()
  })
})

describe("useSessionLink", () => {
  let setActiveSession: jest.SpyInstance
  let setActiveProject: jest.SpyInstance

  beforeEach(() => {
    useUIStore.setState({ selectedGuild: { kind: "dm" }, pendingConversationReveal: null })
    mockReveal.mockClear()
    setActiveSession = jest
      .spyOn(useChatStore.getState(), "setActiveSession")
      .mockImplementation(() => undefined as never)
    setActiveProject = jest
      .spyOn(useProjectStore.getState(), "setActiveProject")
      .mockImplementation(() => undefined as never)
  })

  afterEach(() => jest.restoreAllMocks())

  function run(search: string, lookup: SessionLinkLookup) {
    const callbacks = { onConsumed: jest.fn(), onUnresolved: jest.fn() }
    renderHook(() => useSessionLink({ params: new URLSearchParams(search), lookup, ...callbacks }))
    return callbacks
  }

  it("opens the conversation in its own workspace, then consumes the link", async () => {
    useUIStore.getState().setSelectedGuild({ kind: "team", teamId: "previous-team" })
    const lookup = jest.fn(async () => ({ projectId: "proj-9" }))
    const callbacks = run("session=s1", lookup)
    await waitFor(() => expect(callbacks.onConsumed).toHaveBeenCalledTimes(1))
    expect(lookup).toHaveBeenCalledWith("s1")
    expect(setActiveProject).toHaveBeenCalledWith("proj-9")
    expect(setActiveSession).toHaveBeenCalledWith("s1")
    expect(useUIStore.getState().pendingConversationReveal).toBe("s1")
    expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
    expect(callbacks.onUnresolved).not.toHaveBeenCalled()
  })

  it("opens a group link in its own team instead of clearing it on reconciliation", async () => {
    const callbacks = run("session=group", async () => ({
      projectId: "proj-9",
      kind: "team",
      teamId: "reviewers",
    }))
    await waitFor(() => expect(callbacks.onConsumed).toHaveBeenCalledTimes(1))
    expect(setActiveSession).toHaveBeenCalledWith("group")
    expect(useUIStore.getState().pendingConversationReveal).toBe("group")
    expect(useUIStore.getState().selectedGuild).toEqual({ kind: "team", teamId: "reviewers" })
  })

  it("takes the link up but focuses nothing when the workspace is archived", async () => {
    setActiveProject.mockReturnValue(false)
    const callbacks = run("session=s1", async () => ({ projectId: "archived" }))
    await waitFor(() => expect(callbacks.onConsumed).toHaveBeenCalledTimes(1))
    expect(setActiveSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().pendingConversationReveal).toBeNull()
    // The reason has been told; "this link leads nowhere" would contradict it.
    expect(callbacks.onUnresolved).not.toHaveBeenCalled()
  })

  it("opens a session-bound side chat within its parent's workspace", async () => {
    const lookup = jest.fn(async (id: string) =>
      id === "aside"
        ? {
            kind: "resource-workbench" as const,
            surfaceBinding: { kind: "session" as const, sessionId: "parent" },
          }
        : { projectId: "parent-project" }
    )
    const callbacks = run("session=aside", lookup)
    await waitFor(() => expect(callbacks.onConsumed).toHaveBeenCalledTimes(1))
    expect(setActiveSession).toHaveBeenCalledWith("parent")
    expect(setActiveSession).not.toHaveBeenCalledWith("aside")
    expect(setActiveProject).toHaveBeenCalledWith("parent-project")
    expect(mockReveal).toHaveBeenCalledWith("parent", "aside", undefined, expect.any(AbortSignal))
  })

  it("says so, and focuses nothing, when the conversation does not exist here", async () => {
    const callbacks = run("session=gone", async () => undefined)
    await waitFor(() => expect(callbacks.onUnresolved).toHaveBeenCalledTimes(1))
    expect(callbacks.onConsumed).toHaveBeenCalledTimes(1)
    expect(setActiveSession).not.toHaveBeenCalled()
    expect(useUIStore.getState().pendingConversationReveal).toBeNull()
  })

  it("treats a failed lookup like a missing conversation", async () => {
    const callbacks = run("session=s1", async () => {
      throw new Error("db closed")
    })
    await waitFor(() => expect(callbacks.onUnresolved).toHaveBeenCalledTimes(1))
    expect(setActiveSession).not.toHaveBeenCalled()
  })

  it("opens a files link's file once its conversation is focused", async () => {
    const openFiles = jest.fn(async () => "opened" as const)
    const onFilesUnresolved = jest.fn()
    renderHook(() =>
      useSessionLink({
        params: new URLSearchParams("session=s1&view=files&path=%2Fworkspace%2Fa.ts&line=4"),
        lookup: async () => ({ projectId: "p1" }),
        onConsumed: jest.fn(),
        onUnresolved: jest.fn(),
        onFilesUnresolved,
        openFiles,
      })
    )
    await waitFor(() =>
      expect(openFiles).toHaveBeenCalledWith({ sessionId: "s1", path: "/workspace/a.ts", line: 4 })
    )
    expect(setActiveSession).toHaveBeenCalledWith("s1")
    expect(onFilesUnresolved).not.toHaveBeenCalled()
  })

  it("reports a files link whose file could not be shown, after opening the conversation", async () => {
    const onFilesUnresolved = jest.fn()
    renderHook(() =>
      useSessionLink({
        params: new URLSearchParams("session=s1&view=files&path=%2Fuploads%2Fgone.pdf"),
        lookup: async () => ({}),
        onConsumed: jest.fn(),
        onUnresolved: jest.fn(),
        onFilesUnresolved,
        openFiles: async () => "not-found",
      })
    )
    await waitFor(() => expect(onFilesUnresolved).toHaveBeenCalledWith("not-found"))
    expect(setActiveSession).toHaveBeenCalledWith("s1")
  })

  it("opens no files for a conversation that does not exist", async () => {
    const openFiles = jest.fn(async () => "opened" as const)
    const onUnresolved = jest.fn()
    renderHook(() =>
      useSessionLink({
        params: new URLSearchParams("session=gone&view=files"),
        lookup: async () => undefined,
        onConsumed: jest.fn(),
        onUnresolved,
        openFiles,
      })
    )
    await waitFor(() => expect(onUnresolved).toHaveBeenCalled())
    expect(openFiles).not.toHaveBeenCalled()
  })

  it("does nothing for a message permalink or no link", async () => {
    const lookup = jest.fn(async () => ({}))
    run("session=s1&message=m1", lookup)
    run("", lookup)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(lookup).not.toHaveBeenCalled()
  })
})
