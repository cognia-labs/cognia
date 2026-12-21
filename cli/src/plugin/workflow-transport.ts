import os from "node:os"
import { resolvePluginPath } from "@/lib/plugin/core/plugin-path"
import { resolveHome } from "../config/load"
import type { ClaimClient } from "./workflow-checkpoint"
import {
  WorkspaceRecoveryError,
  openWorkspaceJournal,
  type WorkspaceRecovery,
  type WorkspaceJournal,
} from "./workflow-journal"
import type { RemoteWorkflowWorkspace } from "@/lib/task-workspace/remote-workflow"

export type WorkspaceClient = RemoteWorkflowWorkspace["client"] & ClaimClient
export type Connection = Omit<RemoteWorkflowWorkspace, "client" | "onClose"> & {
  onDisconnect?: () => void
  options?: unknown
  recovery?: Omit<WorkspaceRecovery, "home">
  review?: import("./workflow-review").WorkspaceReviewer
}

interface Channel {
  /** The provider reserves ordinary writes for coordination files. */
  requiresGuardedWrites?: boolean
  identity?: string
  version?: string
  generation: number
  client: WorkspaceClient
  signal: AbortSignal
  close(): void
}

/** Only a trusted caller selects a provider. Keep review decisions, local storage,
 * credentials of other providers and execution identity outside its arguments. */
export async function connectWorkflowWorkspace(pluginId: string, input: Connection) {
  const { options, recovery, review, onDisconnect, ...scope } = input
  const lifetime = new AbortController()
  const signal = AbortSignal.any([scope.signal, lifetime.signal])
  const ensureLive = () => {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(scope.expiresAt) || Date.now() >= scope.expiresAt)
      throw new Error("Remote workflow lease expired")
  }
  ensureLive()
  const [
    { getPluginManager },
    { usePluginStore },
    { getPermissionGuard },
    { openRemoteWorkflowWorkspace },
    { useProposalStore },
  ] = await Promise.all([
    import("@/lib/plugin/core/manager"),
    import("@/stores/plugin-runtime"),
    import("@/lib/plugin/security/permission-guard"),
    import("@/lib/task-workspace/remote-workflow"),
    import("@/lib/workflow/editor/proposal-store"),
  ])
  const manager = getPluginManager()
  const installed = manager.getPlugin(pluginId)
  const main = installed?.manifest.main
  const enabled = () => {
    const current = manager.getPlugin(pluginId)
    return (
      current?.status === "enabled" &&
      current.source === "local" &&
      current.path === installed?.path &&
      current.manifest === installed?.manifest &&
      current.manifest.type === "frontend" &&
      current.manifest.id === pluginId &&
      manager.isFrontendTrusted(pluginId)
    )
  }
  const assertAllowed = () => {
    ensureLive()
    if (
      !enabled() ||
      !installed?.manifest.permissions?.every((p) => getPermissionGuard().check(pluginId, p))
    )
      throw new Error("Remote workspace provider unavailable")
  }
  assertAllowed()
  if (!main || !installed?.path) throw new Error("Missing workspace provider entry")
  let channel: Channel | undefined
  let journal: WorkspaceJournal | undefined
  let proposalKey: string | undefined
  let admitted = false
  const unsubscribe = usePluginStore.subscribe(() => {
    if (!enabled()) close()
  })
  function close() {
    if (lifetime.signal.aborted) return
    unsubscribe()
    scope.signal.removeEventListener("abort", close)
    channel?.signal.removeEventListener("abort", close)
    lifetime.abort()
    onDisconnect?.()
    if (proposalKey) useProposalStore.getState().clearProposalsFor(proposalKey)
    journal?.close(admitted ? recovery?.preserve : !!recovery && recovery.mode !== "new")
    channel?.close()
  }
  scope.signal.addEventListener("abort", close, { once: true })
  try {
    // The loader reuses the activated main module, including its disposal signal.
    const { workflowTransport } = await manager.importPluginEntry(
      resolvePluginPath(installed.path, main),
      pluginId
    )
    assertAllowed()
    const provider = workflowTransport as
      { version?: number; open?(request: unknown): Promise<Channel> } | undefined
    if (provider?.version !== 1 || typeof provider.open !== "function")
      throw new Error("Incompatible workspace provider")
    const transport = await provider.open(
      Object.freeze({
        spaceId: scope.spaceId,
        runId: scope.runId,
        root: scope.root,
        expiresAt: scope.expiresAt,
        signal,
        options,
        assertAllowed,
      })
    )
    if (signal.aborted) {
      transport.close()
      signal.throwIfAborted()
    }
    channel = transport
    transport.signal.throwIfAborted()
    transport.signal.addEventListener("abort", close, { once: true })
    assertAllowed()
    const client = transport.client
    const identity = transport.identity
    if (scope.propose && transport.requiresGuardedWrites && !scope.guardedWrites)
      throw new Error("Remote workflow review unavailable")
    if (
      review &&
      (!identity ||
        !scope.propose ||
        !client.workspaceFileWrite ||
        !client.workspaceGitStatus ||
        !client.workspaceGitDiff)
    )
      throw new Error("Remote workflow review unavailable")
    if (scope.guardedWrites) {
      if (!review || !recovery || scope.squadId) throw new WorkspaceRecoveryError("invalid")
      const { probeGuardedWrites } = await import("./workflow-checkpoint")
      await probeGuardedWrites(client, scope)
      assertAllowed()
    }
    if (recovery) {
      if (
        !identity ||
        scope.propose !== Boolean(review) ||
        (scope.propose && !client.workspaceFileList)
      )
        throw new WorkspaceRecoveryError("invalid")
      journal = openWorkspaceJournal(scope, JSON.stringify([pluginId, identity]), {
        ...recovery,
        home: resolveHome(process.env, os.homedir()),
      })
    }
    const checkpoint = journal
      ? (await import("./workflow-checkpoint")).createWorkspaceCheckpoint(
          journal,
          scope,
          async () => {
            assertAllowed()
            return client
          }
        )
      : undefined
    const restored = await checkpoint?.inspect()
    assertAllowed()
    const lease = await openRemoteWorkflowWorkspace(
      { ...scope, providerId: pluginId, signal, client, onClose: close },
      journal ? (restored?.digest ?? scope.sha256) : undefined
    )
    proposalKey = lease.proposalKey
    assertAllowed()
    await checkpoint?.confirm()
    const reviewer = review
      ? (await import("./workflow-review")).workspaceReview(
          lease,
          review,
          scope,
          checkpoint,
          () => {
            try {
              assertAllowed()
              return true
            } catch {
              return false
            }
          }
        )
      : undefined
    assertAllowed()
    admitted = true
    return {
      workflowId: lease.workflowId,
      proposalKey,
      close: lease.close,
      check: lease.check,
      read: lease.read,
      review: reviewer,
      get version() {
        return transport.version
      },
      recovery:
        recovery && recovery.mode !== "new"
          ? { ...restored, sessionId: scope.sessionId }
          : undefined,
      get generation() {
        return transport.generation
      },
    }
  } catch (error) {
    close()
    if (error instanceof WorkspaceRecoveryError) throw error
    throw new Error("Remote workflow connection failed")
  }
}
