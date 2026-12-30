/**
 * Where a Host starts an external agent for dispatched work (ADR-0224): a phone
 * turn on a Host agent, a scheduled external-agent task, an external teammate, a
 * delegation, and a plugin's external subagent or agent call.
 *
 * The interactive lane resolves a project's runtime environment before it
 * connects an agent (`ensureExternalAgentReady`). These surfaces call this
 * first, and both go through `placeAgentRun`, so the same project gets the same
 * place and the same refusal whoever started the work.
 *
 * - The project comes from the run (its session) or from the working
 *   directory it runs in.
 * - A run with no project has no workspace a container could mount, so it is a
 *   process of the Host, inside the mandatory agent launcher sandbox. A shared
 *   Host refuses it.
 * - A refusal stops the run before any process starts.
 * - An agent already running somewhere other than where this run belongs is
 *   restarted where it belongs.
 */

import { isHeadlessHost } from "@/lib/platform/detect"
import { isTauri } from "@/lib/tauri"
import type { ResolutionSurface } from "@/lib/project-environment/resolve-environment-spec"
import { allRootPaths } from "@/lib/workspace/roots"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

import type { SandboxPlacementOutcome } from "./environment-placement"
import { isPathUnderRoot } from "./policy-bridge"
import type { RunEnvironmentRequest, RunEnvironmentSources } from "./run-environment"

export interface HostAgentRunInput {
  agentId: string
  /** The run's project, when the surface knows it (its session's). */
  projectId?: string
  environment?: EnvironmentChoice
  /** Where the agent works; also how a project is found when none is given. */
  cwd?: string
  /**
   * A path inside the project, when `cwd` is not one: a task lease's working
   * copy lives outside the project it was taken from.
   */
  projectPath?: string
  /** Defaults to `unattended`: nobody is at the Host to approve a notice. */
  surface?: ResolutionSurface
}

export type HostAgentPlacement =
  /** The caller's surface is not served by this Host: nothing was resolved or changed. */
  { kind: "not-a-host" } | { kind: "resolved"; outcome: SandboxPlacementOutcome }

type HostProject = Pick<Project, "id" | "roots">

export interface HostAgentPlacementSources {
  isHost(): boolean
  /** One project with its directories on this Host ({@link withHostRoots}). */
  project(projectId: string): Promise<HostProject | undefined>
  /** All of them, for a run that names only a directory. */
  projects(): Promise<readonly HostProject[]>
  runEnvironment(): Promise<RunEnvironmentSources>
  place(
    request: RunEnvironmentRequest,
    sources: RunEnvironmentSources
  ): Promise<SandboxPlacementOutcome>
  /** Forget any placement for the agent and record that it runs on the host. */
  runOnHost(agentId: string, cwd?: string): Promise<void>
}

/** The project whose root holds `cwd` most closely. */
function projectForCwd(projects: readonly HostProject[], cwd: string): HostProject | undefined {
  let best: { project: HostProject; length: number } | undefined
  for (const project of projects) {
    for (const root of allRootPaths(project)) {
      if (isPathUnderRoot(cwd, root) && (!best || root.length > best.length)) {
        best = { project, length: root.length }
      }
    }
  }
  return best?.project
}

export async function placeHostAgentRun(
  input: HostAgentRunInput,
  sources: HostAgentPlacementSources = defaultHostAgentPlacementSources()
): Promise<HostAgentPlacement> {
  if (!sources.isHost()) return { kind: "not-a-host" }
  const path = input.projectPath ?? input.cwd
  const project = input.projectId
    ? await sources.project(input.projectId)
    : path
      ? projectForCwd(await sources.projects(), path)
      : undefined
  const projectId = project?.id ?? input.projectId
  const runEnvironment = await sources.runEnvironment()
  if (!projectId) {
    if ((await runEnvironment.host(runEnvironment.catalog)).multiTenant) {
      return {
        kind: "resolved",
        outcome: { kind: "refused", code: "org_host_process_forbidden", notices: [] },
      }
    }
    await sources.runOnHost(input.agentId, input.cwd)
    return { kind: "resolved", outcome: { kind: "off" } }
  }
  const outcome = await sources.place(
    {
      agentId: input.agentId,
      projectId,
      ...(input.environment ? { environment: input.environment } : {}),
      project: project ?? null,
      executionRoot: input.cwd,
      surface: input.surface ?? "unattended",
    },
    runEnvironment
  )
  return { kind: "resolved", outcome }
}

/** The parts of the external agent manager a placement restarts through. */
export interface HostAgentManager {
  getAgent(agentId: string): { connectionStatus?: string } | undefined
  reconnect(agentId: string): Promise<void>
}

/**
 * Place the run, refuse it when its environment is refused, and restart a
 * connected agent that is running somewhere else.
 */
export async function ensureHostAgentPlacement(
  input: HostAgentRunInput,
  manager: HostAgentManager,
  sources?: HostAgentPlacementSources
): Promise<HostAgentPlacement> {
  const placement = await placeHostAgentRun(input, sources)
  if (placement.kind === "not-a-host") return placement
  const { outcome } = placement
  const { agentNeedsRespawn, RunEnvironmentRefusedError } = await import("./run-environment")
  if (outcome.kind === "refused") {
    const message = await import("./environment-outcome-message")
      .then((module) => module.outcomeMessage(outcome))
      .catch(() => undefined)
    throw new RunEnvironmentRefusedError(outcome.code, message ?? outcome.code, outcome.detail)
  }
  if (
    manager.getAgent(input.agentId)?.connectionStatus === "connected" &&
    agentNeedsRespawn(input.agentId, outcome, input.cwd)
  ) {
    await manager.reconnect(input.agentId)
  }
  return placement
}

export interface DispatchedAgentContext {
  projectId?: string
  environment?: EnvironmentChoice
  projectPath?: string
}

/**
 * {@link ensureHostAgentPlacement} for a non-chat dispatch site (teammate,
 * delegation, plugin, background task, scheduler). Runs on BOTH headless Hosts
 * and Desktop Tauri hosts (F16), and accepts explicit `projectId`/`environment`
 * /`projectPath` so managed git worktrees never lose project attribution.
 */
export async function placeDispatchedAgent(
  agentId: string,
  cwd: string | undefined,
  manager: HostAgentManager,
  context?: DispatchedAgentContext
): Promise<HostAgentPlacement> {
  if (!isHeadlessHost() && !isTauri()) return { kind: "not-a-host" }
  const input: HostAgentRunInput = {
    agentId,
    ...(cwd ? { cwd } : {}),
    ...(context?.projectId ? { projectId: context.projectId } : {}),
    ...(context?.environment ? { environment: context.environment } : {}),
    ...(context?.projectPath ? { projectPath: context.projectPath } : {}),
  }
  // A refusal or failed placement must stop dispatch before the caller starts
  // an agent.
  return ensureHostAgentPlacement(input, manager, {
    ...defaultHostAgentPlacementSources(),
    isHost: () => true,
  })
}

/**
 * A workspace's directories on this host besides its own folders: the clone
 * of its repository when its folder is not here (ADR-0224), and the
 * checkout a conversation handed to this host with its code works in.
 * A path in either belongs to the workspace, so a run there is placed by the
 * workspace's environment rather than run on the host as if it had none.
 */
export function withHostRoots<T extends HostProject>(
  projects: readonly T[],
  extraRoots: (projectId: string) => readonly string[]
): T[] {
  return projects.map((project) => {
    const known = new Set(project.roots.map((root) => root.path))
    const extra = [...new Set(extraRoots(project.id))].filter((path) => !known.has(path))
    if (extra.length === 0) return project
    return {
      ...project,
      roots: [
        ...project.roots,
        ...extra.map((path, index) => ({ id: `host-root-${index}`, path, isPrimary: false })),
      ],
    }
  })
}

/**
 * The projects `wanted` accepts, with their directories on this Host. Nothing
 * indexes handed-over checkouts, so finding them walks every session of these
 * projects: ask for as few as the question needs.
 */
async function hostProjects(wanted: (project: HostProject) => boolean): Promise<HostProject[]> {
  const [{ useProjectStore }, { knownHostRoots }, { getDb }] = await Promise.all([
    import("@/stores/project/project-store"),
    import("@/lib/remote-host/code-supply/host-project-source"),
    import("@/lib/db/schema"),
  ])
  // No UI loads the store on a headless Host. An empty list would run an
  // agent that names only its folder as a host process.
  await useProjectStore.getState().load()
  const projects = useProjectStore.getState().projects.filter(wanted)
  // Best-effort: a read that fails names no checkouts, and the clones
  // still count.
  const handedOver = await Promise.resolve()
    .then(() =>
      getDb()
        .sessions.where("projectId")
        .anyOf(projects.map((project) => project.id))
        .filter((session) => session.handoffSource === "thread-handoff" && !!session.workingDir)
        .toArray()
    )
    .catch(() => [])
  const checkouts = new Map<string, string[]>()
  for (const session of handedOver) {
    const list = checkouts.get(session.projectId!) ?? []
    list.push(session.workingDir!)
    checkouts.set(session.projectId!, list)
  }
  return withHostRoots(projects, (projectId) => [
    ...knownHostRoots(projectId),
    ...(checkouts.get(projectId) ?? []),
  ])
}

export function defaultHostAgentPlacementSources(): HostAgentPlacementSources {
  return {
    isHost: isHeadlessHost,
    project: async (projectId) => (await hostProjects(({ id }) => id === projectId))[0],
    projects: () => hostProjects(() => true),
    runEnvironment: async () => {
      const { defaultRunEnvironmentSources } = await import("./run-environment")
      return defaultRunEnvironmentSources()
    },
    place: async (request, runEnvironment) => {
      const { placeAgentRun } = await import("./run-environment")
      return placeAgentRun(request, runEnvironment)
    },
    runOnHost: async (agentId, cwd) => {
      const { recordHostRun } = await import("./run-environment")
      recordHostRun(agentId, cwd)
    },
  }
}
