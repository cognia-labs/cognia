/**
 * One entry point for "refresh everything bound in this workspace".
 *
 * Two kinds of binding coexist (spec 2026-09-06, D1):
 *   - `github-repo` in `mirror` mode keeps the ADR-0132 read-only mirror,
 *     refreshed by `runWorkspaceGithubSync`.
 *   - every other binding (`github-repo` in `import` mode, Lark tasklists and
 *     Bitables, plugin providers) goes through `reconcileBinding`.
 *
 * The toolbar button, the scheduler executor and the RPC all call this, so a
 * schedule can never drift from the manual path.
 *
 * Registrations are reconciled once per phase: the mirror phase reconciles the
 * whole set before it runs, and the import phase reconciles again after the
 * mirror's network wait and runs exactly that snapshot. Without a mirror phase
 * the import reconcile is the only one.
 */

import { listIssueProjects } from "@/lib/db/issue-projects"
import { getAllProjects } from "@/lib/db/projects"
import { runWorkspaceGithubSync, type RunWorkspaceGithubSyncResult } from "@/lib/issues/sync-runner"
import { issueSyncTarget, type reconcileBinding } from "./engine"
import { getIssueSyncRegistry, type IssueSyncRegistry } from "./registry"
import type { IssueSyncBinding, IssueSyncFailure, ReconcileOutcome } from "./types"
import { IssueSyncOutcomeError } from "./types"
import {
  remoteContainerId,
  remoteContainerOwners,
  unownedSyncBindings,
  type UnownedSyncBinding,
} from "./bindings"
import { resolvePluginSyncBindings } from "./plugin-resources"
import { reconcileIssueSyncRegistrations, runRegisteredIssueSync } from "./runtime"

export interface RunWorkspaceIssueSyncInput {
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  /** Workspace scope. Omit to sweep every workspace. */
  projectId?: string
  /** Only this provider's bindings (the mirror still runs unless `mirror: false`). */
  providerId?: string
  /** Skip the GitHub mirror refresh. */
  mirror?: boolean
  /** Rebuild the stored cursor with a full scan. */
  full?: boolean
}

/** An unowned binding with the owner's workspace name when that is another workspace. */
export interface ReportedUnownedBinding extends UnownedSyncBinding {
  workspaceName?: string
}

export interface RunWorkspaceIssueSyncResult {
  /** Mirror bindings plus provider bindings considered. Zero means nothing is bound. */
  bindingCount: number
  mirror: RunWorkspaceGithubSyncResult
  outcomes: ReconcileOutcome[]
  failures: IssueSyncFailure[]
  /** Bindings in scope that do not run: another project owns their remote container. */
  unowned: ReportedUnownedBinding[]
}

export interface RunWorkspaceIssueSyncDeps {
  registry?: IssueSyncRegistry
  runMirror?: typeof runWorkspaceGithubSync
  reconcile?: typeof reconcileBinding
  listContainers?: typeof listIssueProjects
}

/**
 * Every provider binding in scope that owns its remote container, in provider
 * registration order.
 */
export async function resolveWorkspaceSyncBindings(
  projectId?: string,
  registry: IssueSyncRegistry = getIssueSyncRegistry(),
  listContainers: typeof listIssueProjects = listIssueProjects
): Promise<IssueSyncBinding[]> {
  // Ownership is install-wide, so the read is too, whatever the scope.
  const containers = await listContainers({})
  const owners = remoteContainerOwners(containers, registry)
  return [
    ...registry
      .list()
      .filter((provider) => !provider.id.startsWith("plugin:"))
      .flatMap((provider) => provider.resolveBindings(containers)),
    ...resolvePluginSyncBindings(containers, registry),
  ].filter((binding) => {
    if (projectId !== undefined && binding.projectId !== projectId) return false
    const id = remoteContainerId(binding.resource, registry)
    const owner = id === undefined ? undefined : owners.get(id)
    return !owner || owner.id === binding.issueProjectId
  })
}

async function reportUnownedBindings(
  bindings: UnownedSyncBinding[]
): Promise<ReportedUnownedBinding[]> {
  if (bindings.length === 0) return []
  const names = new Map((await getAllProjects()).map((workspace) => [workspace.id, workspace.name]))
  return bindings.map((binding) => {
    const name =
      binding.owner.projectId === binding.projectId
        ? undefined
        : (names.get(binding.owner.projectId) ?? binding.owner.projectId)
    return name === undefined ? binding : { ...binding, workspaceName: name }
  })
}

export async function runWorkspaceIssueSync(
  input: RunWorkspaceIssueSyncInput = {},
  deps: RunWorkspaceIssueSyncDeps = {}
): Promise<RunWorkspaceIssueSyncResult> {
  const registry = deps.registry ?? getIssueSyncRegistry()
  const runMirror = deps.runMirror ?? runWorkspaceGithubSync
  const listContainers = deps.listContainers ?? listIssueProjects
  const runtime = {
    registry,
    importBindings: () => resolveWorkspaceSyncBindings(undefined, registry, listContainers),
  }

  const mirror =
    input.mirror === false
      ? { repoCount: 0, results: [], failures: [] }
      : await runMirror(
          {
            ...(input.credentialContext ? { credentialContext: input.credentialContext } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            ...(input.full ? { full: true } : {}),
          },
          { runtime }
        )

  const registrations = new Map(
    registry
      .list()
      .map((provider) => [
        provider.id,
        { provider, signal: registry.signal(provider.id, provider) },
      ])
  )
  // Reconcile after the mirror wait and run exactly that snapshot: a binding
  // added meanwhile has a registration, one removed meanwhile does not.
  const { imported } = await reconcileIssueSyncRegistrations(runtime)
  const bindings = imported.filter(
    (binding) =>
      (input.projectId === undefined || binding.projectId === input.projectId) &&
      (!input.providerId || binding.providerId === input.providerId)
  )

  const outcomes: ReconcileOutcome[] = []
  const failures: IssueSyncFailure[] = []
  // Sequential on purpose: bindings of one provider share a credential and a
  // rate limit, and two bindings can write the same label catalogue.
  for (const binding of bindings) {
    const registration = registrations.get(binding.providerId)
    if (
      !registration ||
      registration.signal.aborted ||
      registry.get(binding.providerId) !== registration.provider
    )
      continue
    const { signal } = registration
    try {
      const outcome = await runRegisteredIssueSync(issueSyncTarget(binding).key, {
        ...(input.full ? { full: true } : {}),
        signal,
        ...(deps.reconcile ? { reconcile: deps.reconcile } : {}),
        ...(input.credentialContext ? { credentialContext: input.credentialContext } : {}),
      })
      if (outcome && "binding" in outcome && !signal.aborted) {
        outcomes.push(outcome)
        if (outcome.status === "failed" || outcome.status === "backoff")
          failures.push({
            binding,
            error: new IssueSyncOutcomeError(outcome.errorCode ?? outcome.status),
          })
      }
    } catch (error) {
      if (!signal.aborted) failures.push({ binding, error })
    }
  }

  const unowned = await reportUnownedBindings(
    unownedSyncBindings(await listContainers({}), registry).filter(
      (binding) => input.projectId === undefined || binding.projectId === input.projectId
    )
  )
  return { bindingCount: mirror.repoCount + bindings.length, mirror, outcomes, failures, unowned }
}
