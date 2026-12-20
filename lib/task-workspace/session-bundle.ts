import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { WorkspaceProvisioning } from "./types"
import { acquireWorkspaceBundle, getWorkspaceBundle } from "./client"
import { runWorkspaceUserAction } from "./user-action"
import type { WorkspaceBundle } from "./types"
import { resolvePullRequestWorkspaceBase } from "./pull-request-base"
import {
  provisioningForProject,
  provisioningForRepositoryRoot,
  withRootProvisioning,
} from "./workspace-provisioning"

export interface SessionBundleBinding {
  context: SessionExecutionContext
  bundle: WorkspaceBundle
  primaryAlias: string
  additionalAliases: string[]
  primaryLogicalRootId: string
  /**
   * The alias each mounted source root is checked out at, keyed by the trimmed
   * source path. The bundle's leases name roots by id, never by path, so this
   * is where a caller holding source-path policy (the Workspace Trust proof)
   * learns which alias inherits it. Input for `remapExactRoots`.
   */
  aliasesBySource: ReadonlyMap<string, string>
  /** True when this call created the bundle, false when it reused one. */
  acquired: boolean
}

/** The single logical root of a session-scoped managed workspace, if it has one. */
export const MANAGED_WORKSPACE_ROOT_ID = "primary"

/** Validate the service-owned single-root contract before trusting its alias. */
export function validateSessionScratchBundle(
  sessionId: string,
  bundle: WorkspaceBundle,
  knownBundleId?: string
) {
  if (bundle.ownerType !== "session" || bundle.ownerRef !== sessionId) {
    throw new Error("Scratch workspace bundle is owned by another session")
  }
  if (knownBundleId && bundle.bundleId !== knownBundleId) {
    throw new Error("Scratch workspace bundle identity changed")
  }
  if (bundle.environmentKind !== "managed" || bundle.state !== "active") {
    throw new Error("Scratch workspace bundle is not an active managed environment")
  }
  const primary = bundle.leases[0]
  if (
    bundle.leases.length !== 1 ||
    !primary ||
    primary.logicalRootId !== MANAGED_WORKSPACE_ROOT_ID ||
    primary.role !== "primary" ||
    primary.bundleId !== bundle.bundleId ||
    !primary.workspaceId ||
    !primary.aliasPath.startsWith("/") ||
    primary.aliasPath.split("/").includes("..")
  ) {
    throw new Error("Scratch workspace bundle has an invalid primary lease")
  }
  return primary
}

/**
 * The roots a `managed`-bound context mounts, or undefined when the context is
 * bound to a Project instead.
 *
 * Throws rather than answering undefined when the binding IS managed but this
 * device has not materialized the directory: falling through to the Project
 * would produce "managed execution requires at least one Project root", which
 * names the wrong object and points at a setup step that would not help. The
 * real repair is to materialize or rebind the managed workspace, and only a
 * shell with a local filesystem can do that.
 */
function managedWorkspaceRoots(
  context: SessionExecutionContext
): { id: string; path: string }[] | undefined {
  if (context.workspaceBinding?.kind !== "managed") return undefined
  const managed = context.managedWorkspace
  if (managed?.availability !== "available" || !managed.localRoot) {
    throw new Error("managed workspace is not available on this device")
  }
  return [{ id: MANAGED_WORKSPACE_ROOT_ID, path: managed.localRoot }]
}

/** Acquire or validate the canonical physical environment for a managed chat. */
export async function ensureSessionExecutionBundle(input: {
  sessionId: string
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  context: SessionExecutionContext
  project: Pick<Project, "id" | "roots" | "workspaceProvisioning">
  /**
   * The turn's Stop. Aborting it while the bundle is being created cancels the
   * checkout on the host (it is keyed by this session as its owner), which
   * kills the git it is waiting on and rolls the worktree back.
   */
  signal?: AbortSignal
  /**
   * Test seam. Production resolves it from the repository's approved
   * `.cognia/workspace.json` plus what this device accepted — see
   * `provisioningForProject`.
   */
  loadProvisioning?: (
    project: Pick<Project, "roots" | "workspaceProvisioning">
  ) => Promise<WorkspaceProvisioning | undefined>
  /**
   * Test seam. Production reads another repository's own approved
   * declaration — see `provisioningForRepositoryRoot`.
   */
  loadRepositoryProvisioning?: (
    project: Pick<Project, "roots" | "workspaceProvisioning">,
    repositoryRoot: string
  ) => Promise<WorkspaceProvisioning | undefined>
}): Promise<SessionBundleBinding> {
  const { context, project, sessionId } = input
  if (context.location !== "managedWorktree" || context.execution?.mode === "local") {
    throw new Error("session does not request managed execution")
  }
  // Two different things arrive here wearing the same `managedWorktree`
  // location. A `project` binding runs the managed contract over the
  // workspace's own roots. A `managed` binding is a chat whose workspace has no
  // directory to bind to at all (`createManagedWorkspaceContext`), so the
  // Project it is attributed to is rootless BY CONSTRUCTION and asking it for a
  // root is asking the wrong object. Its physical environment is the managed
  // directory this device materialized, and that directory is the one root the
  // bundle mounts.
  const managedRoots = managedWorkspaceRoots(context)
  const roots: readonly { id: string; path: string }[] = managedRoots ?? project.roots
  // The context's `rootId` is the repository the chat was pointed at; the
  // bundle's primary lease must name that same root or the worktree alias the
  // turn lands in is a different repository than the one the caller chose. A
  // stale id (root since removed) falls back to primary, matching the rule
  // `startNewSession` applied when the context was created.
  const primaryRoot = managedRoots
    ? managedRoots[0]
    : (roots.find((root) => root.id === context.rootId) ?? primaryRootOf(project))
  if (!primaryRoot) throw new Error("managed execution requires at least one Project root")
  const requestedBase = context.execution?.base ?? { kind: "workingState" as const }
  const resolvedBase = await resolvePullRequestWorkspaceBase(
    primaryRoot.path,
    requestedBase,
    undefined,
    input.credentialContext
  )
  input.signal?.throwIfAborted()

  let bundle = context.execution?.bundleId
    ? await getWorkspaceBundle(context.execution.bundleId)
    : null
  const acquired = !bundle
  if (!bundle) {
    // Sparse checkout, cache links and gitignored includes, applied by the
    // native provisioner as part of CREATING the worktree — a half-provisioned
    // tree handed to an agent is worse than none, so it cannot be a later
    // touch-up. Non-empty only for a repository whose declaration the user
    // approved on this device, or for suggestions they accepted themselves.
    //
    // Each repository brings its own declaration (ADR-0147, 2026-11-08
    // amendment): the chat may be pointed at another repository of the
    // workspace than its primary, and the bundle's other roots are provisioned
    // from their own files, never from the primary's.
    const provisioning = await (input.loadProvisioning ?? provisioningForProject)(project)
    // The workspace primary's file was read there; the host gives it to the
    // repository that folder is in, whichever lease the chat is pointed at.
    const projectPrimary = managedRoots ? undefined : primaryRootOf(project)
    const loadRepository = input.loadRepositoryProvisioning ?? provisioningForRepositoryRoot
    const rootInputs = roots.map((root) => ({
      logicalRootId: root.id,
      role: root.id === primaryRoot.id ? ("primary" as const) : ("additional" as const),
      sourceRoot: root.path,
    }))
    const bundleRoots = projectPrimary
      ? await withRootProvisioning(
          rootInputs,
          (path) => loadRepository(project, path),
          projectPrimary.path
        )
      : rootInputs
    // `task_workspace_bundle_acquire` is `approval: "interactive"`. This is the
    // one call that happens before the turn lease exists, so it carries its own
    // one-shot approval rather than the turn scope opened in `run-lease.ts`.
    // Passed only when there is a signal, so a caller without one makes the
    // same one-argument call it always made.
    const acquireOptions: [] | [{ signal: AbortSignal }] = input.signal
      ? [{ signal: input.signal }]
      : []
    bundle = await runWorkspaceUserAction("task_workspace_bundle_acquire", () =>
      acquireWorkspaceBundle(
        {
          ownerType: "session",
          ownerRef: sessionId,
          projectId: project.id,
          environmentKind: context.execution?.mode === "permanent" ? "permanent" : "managed",
          base: resolvedBase,
          roots: bundleRoots,
          ...(provisioning ? { provisioning } : {}),
          ...(provisioning && projectPrimary ? { provisioningSource: projectPrimary.path } : {}),
          ...(context.requestedWorktreeName
            ? { requestedName: context.requestedWorktreeName }
            : {}),
        },
        ...acquireOptions
      )
    )
  }
  if (bundle.state !== "active") {
    throw new Error(`workspace bundle is not active: ${bundle.bundleId}`)
  }
  if (bundle.environmentKind === "imported") {
    throw new Error("imported environments must be adopted before execution")
  }
  if (bundle.ownerType === "session" && bundle.ownerRef !== sessionId) {
    throw new Error("workspace bundle is owned by another session")
  }

  const leasesByRoot = new Map(bundle.leases.map((lease) => [lease.logicalRootId, lease]))
  const missingRoot = roots.find((root) => !leasesByRoot.has(root.id))
  if (missingRoot) {
    throw new Error(`workspace bundle is missing Project root: ${missingRoot.id}`)
  }
  const projectRootIds = new Set(roots.map((root) => root.id))
  const staleLease = bundle.leases.find((lease) => !projectRootIds.has(lease.logicalRootId))
  if (staleLease) {
    throw new Error(`workspace bundle contains stale Project root: ${staleLease.logicalRootId}`)
  }
  const primaryLease = leasesByRoot.get(primaryRoot.id)
  if (!primaryLease) throw new Error("workspace bundle has no primary root lease")
  const rootLeases = roots.map((root) => {
    const lease = leasesByRoot.get(root.id)!
    return {
      logicalRootId: root.id,
      role: root.id === primaryRoot.id ? ("primary" as const) : ("additional" as const),
      aliasPath: lease.aliasPath,
      workspaceId: lease.workspaceId,
    }
  })
  const now = Date.now()
  const {
    worktreePath: _legacyWorktreePath,
    branch: _legacyBranch,
    baseRef: _legacyBaseRef,
    ...canonicalContext
  } = context
  const nextContext: SessionExecutionContext = {
    ...canonicalContext,
    execution: {
      mode: bundle.environmentKind === "permanent" ? "permanent" : "managed",
      ...(context.execution?.environmentId
        ? { environmentId: context.execution.environmentId }
        : {}),
      bundleId: bundle.bundleId,
      base: resolvedBase,
      roots: rootLeases,
    },
    lifecycle: {
      state: "active",
      createdAt: context.lifecycle?.createdAt ?? bundle.createdAt,
      updatedAt: now,
      pinned: bundle.pinned,
    },
  }

  return {
    context: nextContext,
    bundle,
    primaryAlias: primaryLease.aliasPath,
    additionalAliases: rootLeases
      .filter((lease) => lease.role === "additional")
      .map((lease) => lease.aliasPath),
    primaryLogicalRootId: primaryRoot.id,
    aliasesBySource: new Map(
      roots.map((root) => [root.path.trim(), leasesByRoot.get(root.id)!.aliasPath] as const)
    ),
    acquired,
  }
}
