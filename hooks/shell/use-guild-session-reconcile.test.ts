/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"
import { nextNavEpoch } from "@/lib/ui/nav-epoch"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"
import {
  useGuildSessionReconcile,
  type GuildSessionReconcileInput,
} from "./use-guild-session-reconcile"

function row(partial: Partial<ChatSession>): ChatSession {
  return {
    id: "s",
    title: "t",
    kind: "direct",
    createdAt: 0,
    updatedAt: 0,
    ...partial,
  } as unknown as ChatSession
}

const direct = row({ id: "d1", kind: "direct", updatedAt: 3 })
const team = row({ id: "t1", kind: "team", teamId: "A", updatedAt: 5 })

function run(input: Partial<GuildSessionReconcileInput> = {}) {
  const select = jest.fn()
  const props: GuildSessionReconcileInput = {
    enabled: true,
    sessions: [direct, team],
    activeSession: null,
    activeSessionState: "absent",
    select,
    ...input,
  }
  const view = renderHook((p: GuildSessionReconcileInput) => useGuildSessionReconcile(p), {
    initialProps: props,
  })
  return { select: input.select ?? select, view, props }
}

beforeEach(() => {
  // A fresh run: no conversation chosen, the direct scope, no New-chat intent.
  useChatStore.setState({ activeSessionId: null, activeSessionEpoch: 0 })
  useUIStore.setState({ selectedGuild: { kind: "dm" }, selectedGuildEpoch: 0, chatHomeEpoch: 0 })
  useProjectStore.setState({ activeProjectId: null })
})

describe("useGuildSessionReconcile", () => {
  it("lands a cold start on the welcome instead of resuming the latest conversation", () => {
    const { select } = run()
    expect(select).not.toHaveBeenCalled()
    expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
  })

  it("resumes a sibling once a conversation was chosen in this run and then closed", () => {
    useChatStore.setState({ activeSessionEpoch: nextNavEpoch() })
    const { select } = run()
    expect(select).toHaveBeenCalledWith("d1")
  })

  it("follows a conversation opened by a deep link into its scope", () => {
    useChatStore.setState({ activeSessionId: "t1", activeSessionEpoch: nextNavEpoch() })
    run({ activeSession: team, activeSessionState: "present" })
    expect(useUIStore.getState().selectedGuild).toEqual({ kind: "team", teamId: "A" })
  })

  it("opens a team's latest conversation when the user picks the team", () => {
    useUIStore.getState().setSelectedGuild({ kind: "team", teamId: "A" })
    const { select } = run()
    expect(select).toHaveBeenCalledWith("t1")
  })

  it("clears the open conversation when New chat is the newest intent", () => {
    useChatStore.setState({ activeSessionId: "d1", activeSessionEpoch: nextNavEpoch() })
    useUIStore.getState().requestChatHome()
    const { select } = run({ activeSession: direct, activeSessionState: "present" })
    expect(useChatStore.getState().activeSessionId).toBeNull()
    expect(select).not.toHaveBeenCalled()
  })

  it("waits while the active conversation is still being resolved", () => {
    useChatStore.setState({ activeSessionId: "new", activeSessionEpoch: nextNavEpoch() })
    const { select } = run({ activeSessionState: "pending" })
    expect(select).not.toHaveBeenCalled()
    expect(useChatStore.getState().activeSessionId).toBe("new")
  })

  it("resumes only conversations of the workspace that owns the pane", () => {
    useProjectStore.setState({ activeProjectId: "p1" })
    useChatStore.setState({ activeSessionEpoch: nextNavEpoch() })
    const foreign = row({ id: "f", kind: "direct", projectId: "p2", updatedAt: 9 })
    const local = row({ id: "l", kind: "direct", projectId: "p1", updatedAt: 1 })
    const { select } = run({ sessions: [foreign, local] })
    expect(select).toHaveBeenCalledWith("l")
  })

  it("decides nothing before the shell has mounted", () => {
    useChatStore.setState({ activeSessionEpoch: nextNavEpoch() })
    const { select, view, props } = run({ enabled: false })
    expect(select).not.toHaveBeenCalled()
    view.rerender({ ...props, enabled: true })
    expect(select).toHaveBeenCalledWith("d1")
  })
})
