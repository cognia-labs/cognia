"use client"

import { useLiveQuery } from "dexie-react-hooks"
import type { Character, ChatSession } from "@cognia/agent-config-types"

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import {
  hostChatWork,
  resolveChatSandboxState,
  type ChatSandboxState,
} from "@/lib/sandbox/chat-sandbox-state"
import { sshWorkspaceBindingOf } from "@/lib/terminal/ssh-workspace-binding"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { useSettingsStore } from "@/stores/settings"

/**
 * Whether this chat's turns run on an always-on Host: the one a phone or a web
 * page is paired with, or the one this desktop drives. A chat that is bound to
 * a machine runs there, whichever Host the desktop drives at the moment.
 */
function useOnAlwaysOnHost(session: ChatSession | null | undefined): boolean {
  const snapshot = useRuntimeSnapshot()
  const origin = session?.hostBinding?.origin
  const drivenPlatform = useRemoteHostStore((store) => {
    const hostId = origin ? (origin.kind === "remote" ? origin.hostId : null) : store.activeHostId
    return store.hosts.find((host) => host.id === hostId)?.featureManifest?.platform
  })
  const paired = snapshot.target?.kind === "companion"
  return (paired ? snapshot.host?.platform : drivenPlatform) === "headless"
}

export interface ChatSandbox {
  state: ChatSandboxState
  /** An always-on Host decided the state; the sandbox settings here do not change it. */
  decidedByHost: boolean
}

/**
 * Where a chat's commands and file changes run. `session` is null on the
 * welcome, where the next chat belongs to the active project.
 */
export function useChatSandboxState(
  session: ChatSession | null | undefined,
  character: Pick<Character, "sandboxEnabled" | "sandboxTier"> | null | undefined
): ChatSandbox {
  const appSettings = useSettingsStore((store) => store.settings)
  const externalRuntime = useRuntimeRefForSession(session?.id).kind !== "builtin"
  const onHost = useOnAlwaysOnHost(session)

  const activeProjectId = useProjectStore((store) => store.activeProjectId)
  const projectId = session
    ? session.executionContext?.projectId || session.projectId
    : (activeProjectId ?? undefined)
  const defaultEnvironmentId = useProjectStore(
    (store) => store.projects.find((project) => project.id === projectId)?.defaultEnvironmentId
  )
  const work = useLiveQuery(
    () => (onHost ? hostChatWork(session ?? { projectId }, defaultEnvironmentId) : undefined),
    [onHost, session?.id, session?.executionContext, projectId, defaultEnvironmentId]
  )
  // Until the project's setting is read, the Host's rule without one.
  const hostWork = onHost ? (work ?? "container") : undefined

  const state = resolveChatSandboxState({
    session,
    character,
    appSettings,
    sshWorkspace: sshWorkspaceBindingOf(session) !== null,
    externalRuntime,
    hostWork,
  })
  const hostRule = hostWork === "container" || hostWork === "unknown"
  return { state, decidedByHost: hostRule && (state === "container" || state === "host") }
}
