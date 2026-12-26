/**
 * A workspace moving to an always-on host with the work bound to it
 * (ADR-0224).
 *
 * Workspaces do not sync between devices, so a scheduled task or Bot bound to
 * one used to be refused on the way to a host: the host had no such workspace,
 * and its folders were on this machine's disk. A workspace with a repository
 * (`Project.repository`) can go along instead. The host gets a copy under the
 * same id, with the folders as this device names them and the repository the
 * host clones when it has none of them (`host-project-source.ts`).
 *
 * The copy is written by `project_mutate` on the host. It carries only what
 * locating the code needs: its name and description so it reads the same in
 * both places, its folders and its repository. Conversations, knowledge files
 * and settings stay where they are. The Default workspace never moves: every
 * device has its own under the same id.
 *
 * One setting goes along, because the host acts on it and nobody can set it
 * there: how the workspace's work runs (`environments`). That is the container
 * an environment asks for, or its choice to run as host processes instead. All
 * environments with such a setting go, because a chat can name any of them.
 * Setup scripts, variables and secrets stay behind. A desktop that receives a
 * copy ignores it and keeps its own settings.
 *
 * A conversation continued on the host takes its workspace too, with or
 * without a repository: its code travels as a snapshot, so the copy only has
 * to exist for the conversation to belong to it. Such a copy without a
 * repository leaves the host's existing repository alone.
 */

import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { repositoryRemoteUrl } from "@/lib/workspace/project-repository"
import { stripTrailingSep } from "@/lib/agents/instructions/paths"
import { isHeadlessHost } from "@/lib/platform/detect"
import {
  assertRuntimeSelection,
  hostProcessConflictsWithIsolation,
} from "@/lib/project-environment/runtime-selection"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { Project, ProjectRepository } from "@cognia/plugin-contract/types/plugin/_compat"
import type {
  ProjectEnvironment,
  ProjectRuntimeSelection,
} from "@cognia/plugin-contract/types/project-environment"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"

const MAX_ID = 256
const MAX_NAME = 200
const MAX_DESCRIPTION = 4_000
const MAX_ROOTS = 32
const MAX_PATH = 4_096
const MAX_ENVIRONMENTS = 100

/** One of a workspace's environments, as far as the host acts on it. */
export interface TransferredEnvironment {
  id: string
  name: string
  /** Absent: it asks for nothing, so its work runs in the host's default container. */
  runtime?: ProjectRuntimeSelection
}

/** How a workspace's work runs. */
export interface TransferredEnvironments {
  environments: TransferredEnvironment[]
  /** The one that work without its own uses, out of `environments`. Absent: the host keeps its own. */
  defaultEnvironmentId?: string
}

/** What the host is given of a workspace. Without `environments` it keeps the ones it has. */
export interface TransferredProject extends Partial<TransferredEnvironments> {
  id: string
  name: string
  description?: string
  roots: Pick<WorkspaceRoot, "path" | "label" | "isPrimary">[]
  /** Absent only on the copy a continued conversation takes along. */
  repository?: ProjectRepository
}

export interface ProjectMutateArgs {
  operation: "upsert"
  /** Ties a resend to the move that sent it. */
  operationId: string
  project: TransferredProject
}

export interface ProjectMutateResult {
  id: string
  created: boolean
}

/** Whether `project` can go to a host with its work. */
export function canTransferProject(
  project: Pick<Project, "id" | "repository"> | null | undefined
): project is Pick<Project, "id"> & { repository: ProjectRepository } {
  return Boolean(project && project.id !== DEFAULT_PROJECT_ID && project.repository?.remoteUrl)
}

/** The host's copy of `project`; `null` for one that cannot go. */
export function transferredProject(
  project: Project,
  environments?: TransferredEnvironments
): TransferredProject | null {
  if (!canTransferProject(project)) return null
  return copyOf(project, environments)
}

/**
 * The environments that go along with `project`: the enabled ones that say how
 * work runs, and the default. `undefined` when none of them says it.
 */
export async function transferredEnvironments(
  project: Pick<Project, "id" | "defaultEnvironmentId">
): Promise<TransferredEnvironments | undefined> {
  const { listProjectEnvironments } = await import("@/lib/db/project-environments")
  const stored = await listProjectEnvironments(project.id)
  const asks = (environment: ProjectEnvironment) =>
    environment.isEnabled && environment.runtime !== undefined
  if (!stored.some(asks)) return undefined
  // A default this device does not know was set by another device: leave it.
  // A disabled one goes without its runtime, because nothing here runs in it.
  const usedByDefault = project.defaultEnvironmentId
    ? stored.find((environment) => environment.id === project.defaultEnvironmentId)
    : stored.find((environment) => environment.isEnabled)
  return {
    environments: stored
      .filter((environment) => asks(environment) || environment === usedByDefault)
      .map((environment) => ({
        id: environment.id,
        name: environment.name,
        ...(asks(environment) ? { runtime: environment.runtime } : {}),
      })),
    ...(usedByDefault ? { defaultEnvironmentId: usedByDefault.id } : {}),
  }
}

/**
 * The copy a conversation continued on the host takes along: any
 * workspace but the Default one, which every device has already.
 */
export function handoffProject(
  project: Project,
  environments?: TransferredEnvironments
): TransferredProject | null {
  if (project.id === DEFAULT_PROJECT_ID) return null
  return copyOf(project, environments)
}

function copyOf(
  project: Project,
  environments: TransferredEnvironments | undefined
): TransferredProject {
  return {
    id: project.id,
    name: project.name,
    ...(project.description ? { description: project.description } : {}),
    roots: project.roots.map((root) => ({
      path: root.path,
      ...(root.label ? { label: root.label } : {}),
      isPrimary: root.isPrimary,
    })),
    ...(project.repository ? { repository: project.repository } : {}),
    ...environments,
  }
}

/**
 * What the message of a refused argument starts with. Only the message leaves
 * the host's write channel, so `map_desktop_write_bridge_error` in
 * `crates/cognia-companion-rpc/src/rpc.rs` reads this, strips it, and answers
 * 400 instead of 500.
 */
export const PROJECT_MUTATE_INVALID_SENTINEL = "[PROJECT_MUTATE_INVALID]"

class ProjectMutateError extends Error {
  readonly code = "invalid_argument"
  constructor(message: string) {
    super(`${PROJECT_MUTATE_INVALID_SENTINEL} ${message}`)
    this.name = "ProjectMutateError"
  }
}

function text(value: unknown, field: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new ProjectMutateError(`${field} is required`)
    return undefined
  }
  if (typeof value !== "string") throw new ProjectMutateError(`${field} must be a string`)
  const trimmed = value.trim()
  if (required && !trimmed) throw new ProjectMutateError(`${field} must not be empty`)
  if (trimmed.length > max) throw new ProjectMutateError(`${field} is longer than ${max}`)
  return trimmed || undefined
}

/** Check `project_mutate`'s arguments the way the host must: nothing is trusted. */
export function parseProjectMutate(raw: unknown): ProjectMutateArgs {
  const args = (raw ?? {}) as Record<string, unknown>
  if (args.operation !== "upsert") {
    throw new ProjectMutateError("operation must be upsert")
  }
  const operationId = text(args.operationId, "operationId", MAX_ID)!
  const project = (args.project ?? {}) as Record<string, unknown>
  const id = text(project.id, "project.id", MAX_ID)!
  if (id === DEFAULT_PROJECT_ID) {
    throw new ProjectMutateError("the Default workspace is each device's own and cannot move")
  }
  const name = text(project.name, "project.name", MAX_NAME)!
  const description = text(project.description, "project.description", MAX_DESCRIPTION, false)
  if (!Array.isArray(project.roots) || project.roots.length > MAX_ROOTS) {
    throw new ProjectMutateError(`project.roots must be a list of at most ${MAX_ROOTS}`)
  }
  const roots = project.roots.map((entry, index) => {
    const root = (entry ?? {}) as Record<string, unknown>
    const path = text(root.path, `project.roots[${index}].path`, MAX_PATH)!
    const label = text(root.label, `project.roots[${index}].label`, MAX_NAME, false)
    return { path, ...(label ? { label } : {}), isPrimary: root.isPrimary === true }
  })
  const repository = parseRepository(project.repository)
  const environments = parseEnvironments(project.environments, project.defaultEnvironmentId)
  return {
    operation: "upsert",
    operationId,
    project: {
      id,
      name,
      ...(description ? { description } : {}),
      roots,
      ...(repository ? { repository } : {}),
      ...environments,
    },
  }
}

function parseEnvironments(raw: unknown, rawDefault: unknown): TransferredEnvironments | undefined {
  const defaultEnvironmentId = text(rawDefault, "project.defaultEnvironmentId", MAX_ID, false)
  if (raw === undefined && defaultEnvironmentId === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > MAX_ENVIRONMENTS) {
    throw new ProjectMutateError(
      `project.environments must be a list of at most ${MAX_ENVIRONMENTS}`
    )
  }
  const environments = raw.map((entry, index) =>
    parseEnvironment(entry, `project.environments[${index}]`)
  )
  if (
    defaultEnvironmentId !== undefined &&
    !environments.some((environment) => environment.id === defaultEnvironmentId)
  ) {
    throw new ProjectMutateError(
      "project.defaultEnvironmentId must name one of project.environments"
    )
  }
  return { environments, ...(defaultEnvironmentId ? { defaultEnvironmentId } : {}) }
}

function parseEnvironment(raw: unknown, field: string): TransferredEnvironment {
  const environment = (raw ?? {}) as Record<string, unknown>
  const id = text(environment.id, `${field}.id`, MAX_ID)!
  const name = text(environment.name, `${field}.name`, MAX_NAME)!
  if (environment.runtime === undefined) return { id, name }
  const runtime: unknown = environment.runtime
  try {
    assertRuntimeSelection(runtime)
  } catch (error) {
    throw new ProjectMutateError(
      `${field}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (hostProcessConflictsWithIsolation({ runtime })) {
    throw new ProjectMutateError(
      `${field}.runtime cannot require isolation and run as host processes`
    )
  }
  return { id, name, runtime }
}

function parseRepository(raw: unknown): ProjectRepository | undefined {
  if (raw === undefined || raw === null) return undefined
  const repository = raw as Record<string, unknown>
  const remoteUrl = text(repository.remoteUrl, "project.repository.remoteUrl", MAX_PATH)!
  // Only the form a device records: https, no credential, nothing to normalize.
  if (repositoryRemoteUrl(remoteUrl) !== remoteUrl) {
    throw new ProjectMutateError("project.repository.remoteUrl must be a credential-free https URL")
  }
  const capturedAt = repository.capturedAt
  if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt)) {
    throw new ProjectMutateError("project.repository.capturedAt must be a number")
  }
  return { remoteUrl, capturedAt }
}

/** The project store's writes `project_mutate` uses. */
export interface ProjectMutateStore {
  find(id: string): Project | undefined
  /** Optional root-path lookup so repeated remote workspace creation stays idempotent (C05). */
  findByPrimaryRoot?(path: string): Project | undefined
  /** Awaited, so a real store resolves once the row is written: the answer says it exists. */
  create(project: TransferredProject): unknown
  update(project: TransferredProject): unknown
  /** Store how the workspace's work runs. */
  setEnvironments(projectId: string, sent: TransferredEnvironments): unknown
}

/**
 * `project_mutate` on the host: create the copy, or bring an existing copy's
 * name, folders and repository up to date. A resend is a no-op beyond that.
 */
export async function applyProjectMutate(
  raw: unknown,
  store?: ProjectMutateStore
): Promise<ProjectMutateResult> {
  const { project } = parseProjectMutate(raw)
  const target = store ?? (await loadProjectMutateStore())
  const result = await writeProject(project, target)
  const { environments, defaultEnvironmentId } = project
  if (environments) await target.setEnvironments(result.id, { environments, defaultEnvironmentId })
  return result
}

async function writeProject(
  project: TransferredProject,
  target: ProjectMutateStore
): Promise<ProjectMutateResult> {
  if (target.find(project.id)) {
    await target.update(project)
    return { id: project.id, created: false }
  }
  const primaryPath = (project.roots.find((root) => root.isPrimary) ?? project.roots[0])?.path
  const normalizedPrimary = primaryPath ? stripTrailingSep(primaryPath.trim()) : undefined
  if (normalizedPrimary && target.findByPrimaryRoot) {
    const existingByRoot = target.findByPrimaryRoot(normalizedPrimary)
    if (existingByRoot && !existingByRoot.isArchived) {
      return { id: existingByRoot.id, created: false }
    }
  }
  await target.create(project)
  return { id: project.id, created: true }
}

/**
 * Store what an always-on host is told, all of it or none. Only the name and
 * the runtime are written: anything else a row holds was made on the host's own
 * database. An environment that is not in `sent` stays, because another device
 * may have sent it.
 */
async function storeEnvironments(
  project: Pick<Project, "id" | "defaultEnvironmentId">,
  sent: TransferredEnvironments,
  setDefault: (environmentId: string) => Promise<unknown>
): Promise<void> {
  if (!isHeadlessHost()) return
  const [{ getProjectEnvironment, putProjectEnvironment }, { getDb }] = await Promise.all([
    import("@/lib/db/project-environments"),
    import("@/lib/db/schema"),
  ])
  const db = getDb()
  await db.transaction("rw", db.projectEnvironments, async () => {
    const now = Date.now()
    for (const { id, name, runtime } of sent.environments) {
      const stored = await getProjectEnvironment(id)
      if (stored && stored.projectId !== project.id) {
        throw new ProjectMutateError(`environment ${id} belongs to another workspace`)
      }
      const { runtime: _previous, ...rest }: ProjectEnvironment = stored ?? {
        id,
        projectId: project.id,
        name,
        isEnabled: true,
        setupScript: { default: "" },
        actions: [],
        variables: {},
        keyringReferences: [],
        createdAt: now,
        updatedAt: now,
      }
      await putProjectEnvironment({
        ...rest,
        name,
        isEnabled: true,
        ...(runtime ? { runtime } : {}),
        updatedAt: now,
      })
    }
  })
  const { defaultEnvironmentId } = sent
  if (defaultEnvironmentId && project.defaultEnvironmentId !== defaultEnvironmentId) {
    await setDefault(defaultEnvironmentId)
  }
}

function rootsOf(project: TransferredProject): WorkspaceRoot[] {
  return project.roots.map((root, index) => ({
    id: `transferred-${index}`,
    path: root.path,
    ...(root.label ? { label: root.label } : {}),
    isPrimary: root.isPrimary,
  }))
}

/**
 * The project store, loaded on first use: a pure caller does not need it. A
 * headless Host has no UI that hydrates it, and an unhydrated store neither
 * knows the workspaces it should find nor writes the ones it creates.
 */
export async function loadProjectMutateStore(): Promise<ProjectMutateStore> {
  const { useProjectStore } = await import("@/stores/project/project-store")
  await useProjectStore.getState().load()
  return {
    find: (id) => useProjectStore.getState().projects.find((project) => project.id === id),
    findByPrimaryRoot: (path) => {
      const normalized = stripTrailingSep(path.trim())
      return useProjectStore.getState().projects.find((project) => {
        if (project.isArchived) return false
        const rootPath = primaryRootOf(project)?.path
        return rootPath ? stripTrailingSep(rootPath.trim()) === normalized : false
      })
    },
    create: (project) =>
      useProjectStore.getState().createProjectDurably({
        id: project.id,
        name: project.name,
        description: project.description,
        roots: rootsOf(project),
        ...(project.repository ? { repository: project.repository } : {}),
      }),
    update: (project) =>
      useProjectStore.getState().updateProjectDurably(project.id, {
        name: project.name,
        description: project.description,
        roots: rootsOf(project),
        // A copy without a repository says nothing about one: keep the host's.
        ...(project.repository ? { repository: project.repository } : {}),
      }),
    setEnvironments: async (projectId, sent) => {
      const { projects, updateProjectDurably } = useProjectStore.getState()
      const project = projects.find((candidate) => candidate.id === projectId)
      if (!project) return
      await storeEnvironments(project, sent, (defaultEnvironmentId) =>
        updateProjectDurably(projectId, { defaultEnvironmentId })
      )
    },
  }
}
