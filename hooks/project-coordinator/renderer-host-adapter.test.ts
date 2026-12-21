/** @jest-environment jsdom */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import {
  __resetProjectCoordinatorHostAdapterForTesting,
  getProjectCoordinatorHostAdapter,
} from "@/lib/project-coordinator/host-adapter"
import {
  __resetChatSendBridgeForTesting,
  registerChatSendBridge,
} from "@/hooks/chat/chat-send-bridge"
import {
  createRendererProjectCoordinatorHostAdapter,
  ensureRendererProjectCoordinatorHostAdapter,
} from "./renderer-host-adapter"

describe("renderer-host-adapter", () => {
  beforeEach(() => {
    __resetProjectCoordinatorHostAdapterForTesting()
    useChatStore.getState().clear()
    useProjectStore.setState({ projects: [] })
    useExternalAgentStore.setState({ agents: {} })
  })

  it("bridges project store reads/writes, background holds, and enabled external runtimes", () => {
    const updateProject = jest.fn((id: string, patch: Partial<Project>) => {
      useProjectStore.setState((state) => ({
        projects: state.projects.map((p) => (p.id === id ? { ...p, ...patch } : p)),
      }))
    })
    useProjectStore.setState({
      projects: [{ id: "p1", name: "App", coordinator: { enabled: true } } as Project],
      updateProject,
    })
    useExternalAgentStore.setState({
      agents: {
        codex: { id: "codex", name: "Codex", protocol: "codex-app-server", enabled: true } as never,
        disabled: { id: "disabled", name: "Off", protocol: "acp", enabled: false } as never,
      },
    })

    ensureRendererProjectCoordinatorHostAdapter()
    const adapter = getProjectCoordinatorHostAdapter()

    expect(adapter.getProject("p1")?.name).toBe("App")
    const updated = adapter.updateCoordinator("p1", { goal: "Ship" })
    expect(updated.coordinator?.goal).toBe("Ship")
    expect(updateProject).toHaveBeenCalledTimes(1)

    adapter.holdSession("s1", "project-thread")
    expect(useChatStore.getState().backgroundHolds.s1).toEqual(["project-thread"])
    adapter.releaseSessionHold("s1", "project-thread")
    expect(useChatStore.getState().backgroundHolds.s1).toBeUndefined()

    expect(adapter.listExternalRuntimes()).toEqual([
      { agentId: "codex", name: "Codex", protocol: "codex-app-server" },
    ])
  })

  it("forwards chat-store slice transitions to session subscribers", () => {
    const adapter = createRendererProjectCoordinatorHostAdapter()
    const listener = jest.fn()
    const stop = adapter.subscribeSessions(listener)
    useChatStore.getState().setSessionStatus("t1", "streaming")
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
  })

  it("stamps automatedTurn as project-coordinator on submitMessage (ADR-0239)", async () => {
    const send = jest.fn(async (_text, _sessionId, _producer, onInputAccepted?: () => void) => {
      onInputAccepted?.()
      return "accepted" as const
    })
    registerChatSendBridge(send)
    try {
      const adapter = createRendererProjectCoordinatorHostAdapter()
      await expect(adapter.submitMessage("t1", "PR checks failed")).resolves.toBe(true)
      expect(send).toHaveBeenCalledWith(
        "PR checks failed",
        "t1",
        "project-coordinator",
        expect.any(Function)
      )
    } finally {
      __resetChatSendBridgeForTesting()
    }
  })
})
