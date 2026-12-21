"use client"

/**
 * Desktop/browser renderer implementation of {@link ProjectCoordinatorHostAdapter}.
 *
 * Bridges Zustand stores (`useChatStore`, `useProjectStore`,
 * `useExternalAgentStore`) and the chat send/control bridges into
 * `lib/project-coordinator/host-adapter.ts`, keeping `lib/project-coordinator/`
 * free of React, hooks, and store imports.
 */

import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { fallbackBuiltinRuntimeRef } from "@/lib/agent/session-runtime-choice"
import { sessionStatusOf } from "@/lib/chat/steer-runtime"
import { sendAutomatedChatMessage, submitAutomatedChatMessage } from "@/hooks/chat/chat-send-bridge"
import { stopChatTurn } from "@/hooks/chat/chat-control-bridge"
import { patchCoordinatorConfig } from "@/lib/project-coordinator/config"
import {
  hasProjectCoordinatorHostAdapter,
  registerProjectCoordinatorHostAdapter,
  type ExternalRuntimeOption,
  type ProjectCoordinatorHostAdapter,
} from "@/lib/project-coordinator/host-adapter"

/** Build a host adapter backed by the browser/Tauri renderer stores and chat bridges. */
export function createRendererProjectCoordinatorHostAdapter(): ProjectCoordinatorHostAdapter {
  return {
    submitMessage: (sessionId, text) =>
      submitAutomatedChatMessage(sessionId, text, "project-coordinator"),
    sendMessage: (sessionId, text) =>
      sendAutomatedChatMessage(sessionId, text, "project-coordinator"),
    stopTurn: stopChatTurn,
    holdSession: (sessionId, holderId) =>
      useChatStore.getState().holdInBackground(sessionId, holderId),
    releaseSessionHold: (sessionId, holderId) =>
      useChatStore.getState().releaseBackgroundHold(sessionId, holderId),
    statusOf: sessionStatusOf,
    pendingApprovalsCount: (sessionId) =>
      useChatStore.getState().sessions[sessionId]?.pendingApprovals.length ?? 0,
    subscribeSessions: (listener) =>
      useChatStore.subscribe((state, previous) => {
        if (state.sessions === previous.sessions) return
        listener(state.sessions, previous.sessions)
      }),
    getProject: (projectId) =>
      useProjectStore.getState().projects.find((project) => project.id === projectId),
    listProjects: () => useProjectStore.getState().projects,
    updateCoordinator: (projectId, patch) => {
      const store = useProjectStore.getState()
      const project = store.projects.find((entry) => entry.id === projectId)
      if (!project) throw new Error(`Workspace ${projectId} was not found`)
      store.updateProject(projectId, {
        coordinator: patchCoordinatorConfig(project.coordinator, patch),
      })
      return useProjectStore.getState().projects.find((entry) => entry.id === projectId) ?? project
    },
    listExternalRuntimes: (): ExternalRuntimeOption[] => {
      const agents = useExternalAgentStore.getState().agents
      return Object.values(agents)
        .filter((agent) => agent?.enabled === true)
        .map((agent) => ({
          agentId: agent.id,
          name: agent.name,
          protocol: agent.protocol,
        }))
    },
    defaultBuiltinEngine: () => fallbackBuiltinRuntimeRef().engine,
  }
}

let sharedRendererAdapter: ProjectCoordinatorHostAdapter | null = null

/**
 * Ensure the renderer host adapter is installed when no custom adapter is
 * active. Safe to call repeatedly from renderer components and hooks.
 */
export function ensureRendererProjectCoordinatorHostAdapter(): ProjectCoordinatorHostAdapter {
  if (!hasProjectCoordinatorHostAdapter()) {
    sharedRendererAdapter ??= createRendererProjectCoordinatorHostAdapter()
    registerProjectCoordinatorHostAdapter(sharedRendererAdapter)
  }
  return sharedRendererAdapter ?? createRendererProjectCoordinatorHostAdapter()
}
