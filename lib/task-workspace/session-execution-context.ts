import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { ChatSession } from "@cognia/agent-config-types"
import type {
  ManagedWorktreeLifecycleState,
  SessionExecutionRootLease,
  SessionWorkspaceBaseSpec,
  SessionExecutionContext,
  SessionExecutionLocation,
} from "@cognia/plugin-contract/types/execution-context"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

export interface CreateSessionExecutionContextInput {
  sessionId: string
  projectId: string
  projectRoot: string
  rootId?: string
  /** Absent: the project's default. */
  environment?: EnvironmentChoice
  requestedLocation: SessionExecutionLocation
  isGitRepository: boolean
  baseRef?: string
  base?: SessionWorkspaceBaseSpec
  /** Caller-chosen managed-worktree branch name. Blank is treated as absent. */
  worktreeName?: string
  bundleId?: string
  environmentKind?: "managed" | "permanent"
  rootLeases?: SessionExecutionRootLease[]
  managedWorkspaceId?: string
  managedWorkspaceRoot?: string
  now: number
}

/**
 * What another device may learn of a managed context: its binding, never this
 * device's paths, branch or environment.
 */
export function portableExecutionContext(
  context: SessionExecutionContext
): SessionExecutionContext {
  if (context.workspaceBinding?.kind !== "managed") return context
  const {
    worktreePath: _worktreePath,
    branch: _branch,
    environment: _environment,
    ...portable
  } = context
  return {
    ...portable,
    projectRoot: "",
    execution: context.execution
      ? { mode: context.execution.mode, base: context.execution.base, roots: [] }
      : undefined,
    taskWorkspace: {
      taskId: context.taskWorkspace.taskId,
      workspaceKey: context.taskWorkspace.workspaceKey,
    },
    managedWorkspace: { availability: "missing-on-device" },
  }
}

/**
 * Give a managed context back the project id it was created without.
 *
 * `createManagedWorkspaceContext` stamps `projectId: ""` on every rootless
 * chat, and `materializeManagedWorkspace` carries that through verbatim. The
 * send path then looks the project up by that id, `.find(c => c.id === "")`
 * never matches, and the turn is refused as `managed_project_unavailable`
 * before it starts — on desktop and on web alike.
 *
 * The right value was never a guess: `ChatSession.projectId` is already on the
 * row and `resolveScopeProjectId` guarantees it is non-empty. `planSessionMove`
 * already does exactly this for the same condition (a rootless destination
 * keeps the real project id and takes the managed contract), so this brings the
 * creation path in line with the move path rather than inventing a rule.
 *
 * Returns the context unchanged when there is nothing to repair, so callers can
 * assign the result unconditionally.
 */
export function repairManagedContextProjectId<T extends SessionExecutionContext>(
  context: T | undefined,
  sessionProjectId: string | undefined
): T | undefined {
  if (!context) return context
  if (context.projectId) return context
  const repaired = sessionProjectId?.trim()
  if (!repaired) return context
  return { ...context, projectId: repaired }
}

/**
 * Create the durable binding for a new persisted chat. `managedWorktree`
 * describes the managed execution contract; Task Workspace chooses a Git
 * worktree or its non-Git shadow backend when it materializes that contract.
 */
export function createSessionExecutionContext(
  input: CreateSessionExecutionContextInput
): SessionExecutionContext {
  const location = input.requestedLocation
  const managedWorkspaceId = input.managedWorkspaceId?.trim()
  const workspaceBinding = managedWorkspaceId
    ? ({ kind: "managed", workspaceId: managedWorkspaceId } as const)
    : ({ kind: "project", projectId: input.projectId } as const)
  return {
    execution: {
      mode:
        location === "local"
          ? "local"
          : input.environmentKind === "permanent"
            ? "permanent"
            : "managed",
      ...(input.bundleId ? { bundleId: input.bundleId } : {}),
      base:
        input.base ??
        (input.baseRef ? { kind: "gitRef", gitRef: input.baseRef } : { kind: "workingState" }),
      roots:
        input.rootLeases ??
        (input.projectRoot
          ? [
              {
                logicalRootId: input.rootId ?? "primary",
                role: "primary" as const,
                aliasPath: input.projectRoot,
              },
            ]
          : []),
    },
    location,
    workspaceBinding,
    ...(managedWorkspaceId
      ? {
          managedWorkspace: input.managedWorkspaceRoot
            ? {
                availability: "available" as const,
                localRoot: input.managedWorkspaceRoot,
                materializedAt: input.now,
              }
            : { availability: "missing-on-device" as const },
        }
      : {}),
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    rootId: input.rootId,
    ...(input.environment ? { environment: input.environment } : {}),
    requestedWorktreeName:
      location === "managedWorktree" ? input.worktreeName?.trim() || undefined : undefined,
    taskWorkspace: {
      taskId: `task-workspace:${input.sessionId}`,
      workspaceKey: managedWorkspaceId ?? input.sessionId,
    },
    lifecycle:
      location === "managedWorktree"
        ? {
            state: "requested",
            createdAt: input.now,
            updatedAt: input.now,
            pinned: false,
          }
        : undefined,
  }
}

/**
 * The primary root of a bundle work can run in. Throws for a bundle that is
 * not active, is imported, or has no primary root.
 */
export function usableBundlePrimary(bundle: WorkspaceBundle): WorkspaceBundle["leases"][number] {
  if (bundle.state !== "active") {
    throw new Error(`Workspace bundle ${bundle.bundleId} is ${bundle.state}, not active`)
  }
  if (bundle.environmentKind === "imported") {
    throw new Error(`Workspace bundle ${bundle.bundleId} is imported; turns cannot run in it`)
  }
  const primary = bundle.leases.find((lease) => lease.role === "primary")
  if (!primary) throw new Error(`Workspace bundle ${bundle.bundleId} has no primary root`)
  return primary
}

/**
 * The binding of turns that run in an existing workspace bundle: a delivery's
 * isolated workspace (ADR-0264 §5), which every engine run of the delivery
 * shares. The bundle is named (`execution.bundleId`) and its roots are its
 * leases, so the scheduler runs the turn in that bundle and refuses it once
 * the bundle is no longer active, instead of creating a worktree of its own.
 * The task-workspace identity is the bundle's, so every turn keeps it.
 *
 * Throws for a bundle no turn can run in: not active, imported, or without a
 * primary root.
 */
export function bundleExecutionContext(
  bundle: WorkspaceBundle,
  input: { projectId: string; now: number }
): SessionExecutionContext {
  const primary = usableBundlePrimary(bundle)
  return createSessionExecutionContext({
    sessionId: `bundle:${bundle.bundleId}`,
    projectId: input.projectId,
    projectRoot: primary.aliasPath,
    rootId: primary.logicalRootId,
    requestedLocation: "managedWorktree",
    isGitRepository: true,
    bundleId: bundle.bundleId,
    environmentKind: bundle.environmentKind === "permanent" ? "permanent" : "managed",
    rootLeases: bundle.leases.map((lease) => ({
      logicalRootId: lease.logicalRootId,
      role: lease.role,
      aliasPath: lease.aliasPath,
      workspaceId: lease.workspaceId,
    })),
    now: input.now,
  })
}

/** Repeated turns must keep the same task/worktree identity. */
export function bindExecutionRun(
  context: SessionExecutionContext,
  runId: string
): SessionExecutionContext {
  return {
    ...context,
    taskWorkspace: { ...context.taskWorkspace, runId },
  }
}

export function bindExecutionBundleTurn(
  context: SessionExecutionContext,
  bundleTurnId: string,
  primaryRunId?: string
): SessionExecutionContext {
  return {
    ...context,
    taskWorkspace: {
      ...context.taskWorkspace,
      ...(primaryRunId ? { runId: primaryRunId } : {}),
      bundleTurnId,
    },
  }
}

/**
 * Where `session` works, with another environment chosen. A conversation that
 * never recorded a place works in its workspace's own folder.
 */
export function contextWithEnvironment(
  session: Pick<ChatSession, "id" | "executionContext">,
  project: Pick<Project, "id" | "roots"> | undefined,
  choice: EnvironmentChoice,
  now: number
): SessionExecutionContext {
  // Following the default is stored as no choice, like in a new conversation.
  const environment = choice.kind === "default" ? undefined : choice
  if (session.executionContext) {
    const { environment: _previous, ...context } = session.executionContext
    return { ...context, ...(environment ? { environment } : {}) }
  }
  const root = project && primaryRootOf(project)
  if (!project || !root) throw new Error("The conversation has no workspace folder")
  return createSessionExecutionContext({
    sessionId: session.id,
    projectId: project.id,
    projectRoot: root.path,
    ...(root.id ? { rootId: root.id } : {}),
    ...(environment ? { environment } : {}),
    requestedLocation: "local",
    isGitRepository: false,
    now,
  })
}

export function transitionManagedWorktree(
  context: SessionExecutionContext,
  state: ManagedWorktreeLifecycleState,
  now: number
): SessionExecutionContext {
  if (context.location !== "managedWorktree" || !context.lifecycle) {
    throw new Error("Managed worktree transition requires a managed-worktree context")
  }
  return {
    ...context,
    lifecycle: { ...context.lifecycle, state, updatedAt: now },
  }
}

/** Scheduled setup failures are never bypassable. */
export function canBypassEnvironmentSetup(surface: "interactive" | "scheduled"): boolean {
  return surface === "interactive"
}

/** Resolve only an explicitly available device-local root; never guess one. */
export function resolveSessionWorkspaceRoot(context: SessionExecutionContext): string | undefined {
  const primary = context.execution?.roots.find((root) => root.role === "primary")
  if (primary) return primary.aliasPath
  if (context.workspaceBinding?.kind !== "managed") return context.projectRoot || undefined
  return context.managedWorkspace?.availability === "available"
    ? context.managedWorkspace.localRoot
    : undefined
}
