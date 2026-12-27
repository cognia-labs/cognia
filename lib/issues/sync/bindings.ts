/**
 * Pure helpers over `IssueProjectResource` that the providers, the resource
 * dialog and the inspector share, so a new resource kind is described once.
 */

import type { IssueProject, IssueProjectResource } from "@cognia/plugin-contract/types/issues/index"
import { pluginResourceState } from "./plugin-resources"
import type { IssueSyncRegistry } from "./registry"

/** A stable identity for a resource within its container (React keys, dedup). */
export function resourceKey(resource: IssueProjectResource): string {
  switch (resource.kind) {
    case "plugin":
      return pluginResourceState(resource).key
    case "github-repo":
      return `github-repo:${resource.repoFullName}`
    case "workspace-root":
      return `workspace-root:${resource.rootId}`
    case "lark-tasklist":
      return `lark-tasklist:${resource.adapterId}:${resource.tasklistGuid}`
    case "lark-bitable":
      return `lark-bitable:${resource.adapterId}:${resource.appToken}:${resource.tableId}`
    default:
      return "unavailable"
  }
}

/** What a row prints for the resource. Never localised: these are identifiers. */
export function resourceLabel(resource: IssueProjectResource): string {
  switch (resource.kind) {
    case "plugin": {
      const state = pluginResourceState(resource)
      return state.status === "ready" ? state.label : (resource.name ?? resource.providerId)
    }
    case "github-repo":
      return resource.repoFullName
    case "workspace-root":
      return resource.rootId
    case "lark-tasklist":
      return resource.name
    case "lark-bitable":
      return resource.name
    default:
      return "unavailable"
  }
}

/** Whether the resource feeds the sync engine (as opposed to a directory reference). */
export function isSyncedResource(resource: IssueProjectResource): boolean {
  switch (resource.kind) {
    case "plugin":
      return pluginResourceState(resource).status === "ready"
    case "github-repo":
      return true
    case "lark-tasklist":
    case "lark-bitable":
      return true
    case "workspace-root":
      return false
    default:
      return false
  }
}

/** Whether a `github-repo` binding imports rows rather than mirroring them. */
export function isGithubImportBinding(resource: IssueProjectResource): boolean {
  return resource.kind === "github-repo" && resource.sync?.mode === "import"
}

/**
 * The remote container a synced resource names, whichever account, mode or
 * local container binds it. `undefined` for a directory, or a plugin resource
 * whose provider cannot describe it right now.
 */
export function remoteContainerId(
  resource: IssueProjectResource,
  registry?: IssueSyncRegistry
): string | undefined {
  switch (resource.kind) {
    case "github-repo":
      return `github-repo:${resource.repoFullName.toLowerCase()}`
    case "lark-tasklist":
      return `lark-tasklist:${resource.tasklistGuid}`
    case "lark-bitable":
      return `lark-bitable:${resource.appToken}:${resource.tableId}`
    case "plugin": {
      const state = pluginResourceState(resource, registry)
      return state.status === "ready" ? state.key : undefined
    }
    default:
      return undefined
  }
}

/** The project a remote container syncs into. */
export type RemoteContainerOwner = Pick<IssueProject, "id" | "projectId" | "name">

/**
 * The one owner of every bound remote container. A mirror row's key and an
 * imported issue's external key are install-wide, so a second binding could
 * never receive the items: the first bound wins (container id breaks a tie)
 * and the rest are reported, not run. `containers` must be every container of
 * the install, or an owner in another workspace is missed.
 */
export function remoteContainerOwners(
  containers: readonly IssueProject[],
  registry?: IssueSyncRegistry
): Map<string, RemoteContainerOwner> {
  const claims = containers
    .flatMap((container) =>
      (container.resources ?? []).map((resource) => ({
        container,
        // A plugin resource records no time: it yields to one that does.
        addedAt: "addedAt" in resource ? resource.addedAt : Number.MAX_SAFE_INTEGER,
        resource,
      }))
    )
    .sort((a, b) => a.addedAt - b.addedAt || a.container.id.localeCompare(b.container.id))
  const owners = new Map<string, RemoteContainerOwner>()
  for (const { container, resource } of claims) {
    const id = remoteContainerId(resource, registry)
    if (id === undefined || owners.has(id)) continue
    owners.set(id, { id: container.id, projectId: container.projectId, name: container.name })
  }
  return owners
}

/** A synced binding that does not run because another project owns its remote container. */
export interface UnownedSyncBinding {
  /** What the row prints: the repository, tasklist or table. */
  label: string
  issueProjectId: string
  projectId: string
  owner: RemoteContainerOwner
}

export function unownedSyncBindings(
  containers: readonly IssueProject[],
  registry?: IssueSyncRegistry
): UnownedSyncBinding[] {
  const owners = remoteContainerOwners(containers, registry)
  return containers.flatMap((container) =>
    (container.resources ?? []).flatMap((resource) => {
      const id = remoteContainerId(resource, registry)
      const owner = id === undefined ? undefined : owners.get(id)
      return owner && owner.id !== container.id
        ? [
            {
              label: resourceLabel(resource),
              issueProjectId: container.id,
              projectId: container.projectId,
              owner,
            },
          ]
        : []
    })
  )
}

/** Refused bind: the remote container already syncs into another project. */
export class RemoteContainerOwnedError extends Error {
  constructor(
    readonly label: string,
    readonly owner: RemoteContainerOwner
  ) {
    super(`${label} already syncs into project "${owner.name}"`)
    this.name = "RemoteContainerOwnedError"
    Object.setPrototypeOf(this, RemoteContainerOwnedError.prototype)
  }
}
