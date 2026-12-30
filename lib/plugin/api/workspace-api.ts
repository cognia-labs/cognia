/**
 * Plugin Workspace Backend API.
 *
 * Lets a plugin contribute an issue-loop / sandbox-runner backend to the
 * shared `workspace-backend-registry`. Plugins call
 * `ctx.workspace.registerBackend(...)` from `activate()`, or declare
 * `manifest.workspaceBackends[]` and let `workspace-backend-bridge.ts`
 * resolve the lazy factory on plugin enable.
 *
 * Backend ids are namespaced as `<pluginId>:<backendId>`. The host dispatches
 * on the unprefixed *kind* via `resolveWorkspaceBackendByKind` (e.g.
 * `cloneToWorkspace({ backend: "e2b" })` finds `cognia-e2b-sandbox:e2b`), so
 * plugins never need to know how the host names backends. ADR-0026 §2 §D.
 *
 * Auto-cleanup on plugin disable is wired through
 * `clearWorkspaceBackendsForPlugin(pluginId)`.
 *
 * The API also has a *consumer* half (`acquire` / `walk` / `read` /
 * `changedSince`), added with ADR-0145. Registration alone left the contract
 * half-built: a plugin could contribute a backend and read back one it had
 * registered itself, and nothing anywhere let it obtain a checkout to work in.
 * See `lib/plugin/workspace/acquire.ts` for the containment rules.
 */

import { invokeEgressMethod } from "@/lib/plugin/security/permission-guard"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { createPluginSystemLogger } from "../core/logger"
import {
  registerWorkspaceBackend,
  unregisterWorkspaceBackend,
  getWorkspaceBackend,
} from "@/lib/github/workspace-backend-registry"
import { allRootPaths } from "@/lib/workspace/roots"
import { getActiveWorkspaceRoot } from "./workspace-root"
import { pluginHasApiPermission } from "./permission-api"
import { hasApiOrGuardPermission } from "./api-permission-gate"
import { getPermissionGuard } from "../security/permission-guard"
import { getPluginConsentBroker } from "../security/consent-broker"
import {
  validateWorkspaceCloneHosts,
  DEFAULT_WORKSPACE_CLONE_HOSTS,
} from "../workspace/clone-hosts"
import type {
  PluginPermission,
  PluginAPIPermission,
  PluginManifest,
} from "@cognia/plugin-contract/types/plugin/plugin"
import {
  acquireBotWorkspace,
  assertOwnedBotWorkspace,
  captureBotWorkspace,
  publishBotWorkspace,
} from "../workspace/bot-run"
import {
  acquireWorkspace,
  changedSince,
  defaultAcquireDeps,
  forgetWorkspaceCheckouts,
  workspaceCheckoutOwner,
  readHandleFile,
  releaseWorkspace,
  walkHandle,
} from "@/lib/plugin/workspace/acquire"
import {
  forgetIssuedRoot,
  forgetIssuedRoots,
  noteIssuedRoot,
} from "@/lib/plugin/workspace/issued-roots"
import type { PluginWorkspaceAPI } from "@cognia/plugin-contract/lib/plugin/api/workspace-api"
import type { PluginWorkspaceHandle } from "@cognia/plugin-contract/lib/plugin/workspace/acquire"
import type { WorkflowRunOrigin } from "@cognia/plugin-contract/types/workflow/visual"
export type { PluginWorkspaceAPI } from "@cognia/plugin-contract/lib/plugin/api/workspace-api"

const ownedByPlugin = new Map<string, Set<string>>()

/**
 * The directory a workflow run works in, as a handle for the plugin whose step
 * runs. It is the run's own, which can be a managed worktree outside every open
 * project, and never the folder on screen.
 */
export async function acquireRunWorkspace(
  pluginId: string,
  run: { origin?: WorkflowRunOrigin; projectId?: string },
  /** The project's folder, for a step that runs outside an admitted run. */
  projectFolder: () => Promise<string | undefined>
): Promise<PluginWorkspaceHandle> {
  if (!hasApiOrGuardPermission(pluginId, "filesystem:read"))
    throw noRunWorkspace("Workflow workspace requires filesystem:read")
  const root = run.origin ? run.origin.workspaceRoot : await projectFolder()
  if (!root)
    throw noRunWorkspace(
      run.origin?.sessionId
        ? "The conversation this workflow run came from has no directory on this machine"
        : run.projectId
          ? `Workflow project ${run.projectId} has no folder on this machine`
          : "This workflow run has no project"
    )
  return acquireWorkspace(
    { kind: "local-path", path: root },
    defaultAcquireDeps(pluginId, () => [root])
  )
}

/** Running the step again would find the same thing missing. */
const noRunWorkspace = (message: string) =>
  Object.assign(new Error(message), { retryable: false as const })

export function createWorkspaceAPI(
  pluginId: string,
  manifest: Pick<PluginManifest, "permissions" | "workspaceCloneHosts"> = {}
): PluginWorkspaceAPI {
  const logger = createPluginSystemLogger(pluginId)
  let checkouts: ReturnType<typeof workspaceCheckoutOwner> | undefined
  const checkoutOwner = () => (checkouts ??= workspaceCheckoutOwner(pluginId))
  const declaredPermissions = new Set(manifest.permissions ?? [])
  const allowedCloneHosts = Object.freeze(validateWorkspaceCloneHosts(manifest.workspaceCloneHosts))
  const requirePermissions = (...permissions: PluginPermission[]) => {
    for (const permission of permissions)
      if (
        !pluginHasApiPermission(pluginId, permission as PluginAPIPermission) &&
        !getPermissionGuard().check(pluginId, permission, "workspace-api")
      )
        throw new Error(`workspace API requires ${permission}`)
  }
  return {
    getActiveRoot: getActiveWorkspaceRoot,
    registerBackend({ id, label, description, backend }) {
      const prefixed = `${pluginId}:${id}`
      const owned = ownedByPlugin.get(pluginId) ?? new Set<string>()
      if (owned.has(prefixed)) {
        throw new Error(
          `[workspace-api] plugin ${pluginId} already registered a backend with id "${id}"`
        )
      }
      registerWorkspaceBackend({
        backendId: prefixed,
        pluginId,
        label,
        description,
        backend,
      })
      owned.add(prefixed)
      ownedByPlugin.set(pluginId, owned)
      logger.info(`[workspace] registered backend "${prefixed}"`)
      return {
        backendId: prefixed,
        unregister: () => {
          if (!owned.has(prefixed)) return
          unregisterWorkspaceBackend(prefixed)
          owned.delete(prefixed)
          if (owned.size === 0) ownedByPlugin.delete(pluginId)
          logger.info(`[workspace] unregistered backend "${prefixed}"`)
        },
      }
    },
    getBackend(id) {
      return getWorkspaceBackend(`${pluginId}:${id}`)
    },
    listRegistered() {
      return Array.from(ownedByPlugin.get(pluginId) ?? [])
    },

    acquire(spec) {
      if (spec.kind === "bot-run")
        requirePermissions("filesystem:write", "git:write", "integrations:read")
      return invokeEgressMethod(
        pluginExecutionContext(pluginId) ?? {},
        async () => {
          if (spec.kind === "bot-run") {
            requirePermissions("filesystem:write", "git:write", "integrations:read")
            const handle = await acquireBotWorkspace(
              pluginId,
              spec,
              defaultAcquireDeps(pluginId, openWorkspaceRoots)
            )
            noteIssuedRoot(pluginId, handle)
            return handle
          }
          const handle = await acquireWorkspace(spec, {
            ...defaultAcquireDeps(pluginId, openWorkspaceRoots),
            checkoutOwner: checkoutOwner(),
            assertRemoteAccess: () => requirePermissions("git:write"),
            allowedCloneHosts,
            authorizeRemote: async (remote) => {
              if (!declaredPermissions.has("git:write"))
                throw new Error("workspace clone requires the manifest to declare git:write")
              requirePermissions("git:write")
              const credentials = DEFAULT_WORKSPACE_CLONE_HOSTS.includes(remote.host)
                ? "This may use your saved Git credentials for this host."
                : "Your saved Git credentials will not be used for this host."
              const allowed = await getPluginConsentBroker().request({
                pluginId,
                permission: "git:write",
                scope: `workspace-clone:${remote.host}`,
                reason: `Clone or refresh ${remote.url}. ${credentials}`,
              })
              if (!allowed) throw new Error("Workspace clone consent denied")
              // The consent overlay can stay open while a grant is revoked,
              // forbidden, or the active profile is locked.
              requirePermissions("git:write")
            },
          })
          noteIssuedRoot(pluginId, handle)
          return handle
        },
        {},
        [],
        pluginId
      ) as ReturnType<PluginWorkspaceAPI["acquire"]>
    },
    snapshot: (handle) => {
      requirePermissions("filesystem:read", "git:read")
      return captureBotWorkspace(pluginId, handle)
    },
    publish: (handle, input) => {
      requirePermissions("filesystem:write", "git:write", "integrations:execute")
      return publishBotWorkspace(pluginId, handle, input)
    },
    async walk(handle, options) {
      requirePermissions("filesystem:read")
      if (handle.origin === "bot-run") await assertOwnedBotWorkspace(pluginId, handle)
      return walkHandle(handle, options)
    },
    async read(handle, relPath, options) {
      requirePermissions("filesystem:read")
      if (handle.origin === "bot-run") await assertOwnedBotWorkspace(pluginId, handle)
      return readHandleFile(handle, relPath, options)
    },
    async changedSince(handle, ref) {
      requirePermissions("filesystem:read")
      if (handle.origin === "bot-run") await assertOwnedBotWorkspace(pluginId, handle)
      return changedSince(handle, ref)
    },
    async release(handle) {
      if (handle.origin === "bot-run") {
        await assertOwnedBotWorkspace(pluginId, handle)
        throw new Error("Bot workspaces are retained with their run for approval and recovery")
      }
      if (!checkouts) return false
      return releaseWorkspace(
        handle,
        { ...defaultAcquireDeps(pluginId, openWorkspaceRoots), checkoutOwner: checkouts },
        (root) => forgetIssuedRoot(pluginId, root)
      )
    },
  }
}

/**
 * Every root the user currently has open, across projects.
 *
 * Imported lazily so plugin API modules do not pull the project store (and
 * Dexie behind it) into import graphs that never touch workspaces. Shared by
 * `ctx.workspace`, `ctx.ocr`, and `ctx.eval` as one canonical source of truth.
 */
export async function openWorkspaceRoots(options?: {
  includeDbFallback?: boolean
}): Promise<string[]> {
  try {
    const { useProjectStore } = await import("@/stores/project/project-store")
    const projects = useProjectStore.getState?.()?.projects ?? []
    const storeRoots = Object.values(projects).flatMap((project) => allRootPaths(project))
    if (storeRoots.length > 0 || !options?.includeDbFallback) return storeRoots
  } catch {
    if (!options?.includeDbFallback) return []
  }
  try {
    const { getDb } = await import("@/lib/db/schema")
    const dbProjects = await getDb().projects.toArray()
    return dbProjects.flatMap((project) => allRootPaths(project))
  } catch {
    return []
  }
}

/**
 * Drop every backend the plugin owns, and the checkouts the Host vouches for.
 * Called by the plugin manager on disable / unload. Safe to call multiple times.
 */
export function clearWorkspaceBackendsForPluginContext(pluginId: string): void {
  forgetWorkspaceCheckouts(pluginId)
  forgetIssuedRoots(pluginId)
  const owned = ownedByPlugin.get(pluginId)
  if (!owned) return
  for (const id of owned) {
    unregisterWorkspaceBackend(id)
  }
  ownedByPlugin.delete(pluginId)
}

/** Test-only. */
export function __resetWorkspaceApiForTesting(): void {
  ownedByPlugin.clear()
}
