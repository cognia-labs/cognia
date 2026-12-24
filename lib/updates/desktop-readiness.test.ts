/** @jest-environment jsdom */
import { useChatStore } from "@/stores/chat/chat-store"
import { useSkillsStore } from "@/stores/skills/skills-store"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import { flushAllPendingDrafts, setDraftDebounced } from "@/lib/db/chat-drafts"
import { startLeaseHeartbeat, stopLeaseHeartbeat } from "@/lib/workflow/runtime/run-lease"
import { ensureDesktopReadinessGuard, inspectDesktopActiveWork } from "./desktop-readiness"
import { registerDesktopActiveWorkGuard } from "@/lib/tauri/updater"

afterEach(() => {
  registerDesktopActiveWorkGuard(null)
  useChatStore.setState({ sessions: {} })
  useTerminalStore.setState({ sessions: {} })
  useSkillsStore.setState({
    editorWorkspace: {
      activeSkillId: null,
      openFiles: [],
      activeFileId: null,
      rightPaneOpen: true,
    },
  })
})

describe("inspectDesktopActiveWork (HU-05)", () => {
  it("reports idle when no chats, terminals, or unsaved drafts are active", () => {
    expect(inspectDesktopActiveWork()).toEqual({
      activeChats: 0,
      runningTerminals: 0,
      unsavedSkillFiles: 0,
      runningWorkflows: 0,
      pendingDraftWrites: 0,
      hasActiveWork: false,
      workIds: [],
    })
  })

  it("counts streaming chats, running terminals, and dirty skill drafts", () => {
    useChatStore.setState({
      sessions: {
        c1: { status: "streaming" } as never,
        c2: { status: "awaiting_approval" } as never,
        c3: { status: "idle" } as never,
      },
    })
    useTerminalStore.setState({
      sessions: {
        t1: { status: "running" } as never,
        t2: { status: "idle" } as never,
      },
    })
    useSkillsStore.setState({
      editorWorkspace: {
        activeSkillId: "s1",
        activeFileId: "main",
        rightPaneOpen: true,
        openFiles: [
          {
            id: "main",
            kind: "main",
            path: "SKILL.md",
            language: "markdown",
            draftContent: "edited",
            savedContent: "saved",
          },
          {
            id: "clean",
            kind: "resource",
            path: "scripts/a.sh",
            language: "shell",
            draftContent: "same",
            savedContent: "same",
          },
        ],
      },
    })

    expect(inspectDesktopActiveWork()).toEqual({
      activeChats: 2,
      runningTerminals: 1,
      unsavedSkillFiles: 1,
      runningWorkflows: 0,
      pendingDraftWrites: 0,
      hasActiveWork: true,
      workIds: ["chat:c1", "chat:c2", "terminal:t1", "file:s1:main"],
    })
    ensureDesktopReadinessGuard()
  })

  it("counts running workflows and pending composer draft writes (HU-05)", async () => {
    const stop1 = startLeaseHeartbeat("wf-run-1", { ttlMs: 60_000 })
    const stop2 = startLeaseHeartbeat("wf-run-2", { ttlMs: 60_000 })
    setDraftDebounced("ses_readiness", "draft text", [], 60_000)
    try {
      expect(inspectDesktopActiveWork()).toEqual({
        activeChats: 0,
        runningTerminals: 0,
        unsavedSkillFiles: 0,
        runningWorkflows: 2,
        pendingDraftWrites: 1,
        hasActiveWork: true,
        // A draft write is flushed before the app closes, so it is not listed.
        workIds: ["workflow:wf-run-1", "workflow:wf-run-2"],
      })
    } finally {
      stop1()
      stop2()
      stopLeaseHeartbeat("wf-run-1")
      stopLeaseHeartbeat("wf-run-2")
      await flushAllPendingDrafts().catch(() => undefined)
    }
  })
})
