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
 * Its environments go along once, whole, when the host makes the workspace: the
 * host owns them from then on (ADR-0281), so a workspace it already has keeps
 * its own whatever is sent. Secret values stay in this device's keyring; only
 * their names go. The host's owner approves a copy with environments as it is
 * sent.
 *
 * A conversation continued on the host takes its workspace too, with or
 * without a repository: its code travels as a snapshot, so the copy only has
 * to exist for the conversation to belong to it. Such a copy without a
 * repository leaves the host's existing repository alone.
 */

import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { repositoryRemoteUrl } from "@/lib/workspace/project-repository"
import { stripTrailingSep } from "@/lib/agents/instructions/paths"
import type { ProjectEnvironmentDefinition } from "@/lib/db/project-environments"
import { BootstrapAgentValidationError } from "@/lib/project-environment/bootstrap-agent"
import {
  HostRequestInvalidError,
  parseEnvironmentDefinitions,
} from "@/lib/project-environment/environment-request"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { Project, ProjectRepository } from "@cognia/plugin-contract/types/plugin/_compat"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"

const MAX_ID = 256
const MAX_NAME = 200
const MAX_DESCRIPTION = 4_000
const MAX_ROOTS = 32
const MAX_PATH = 4_096

/** The environments a workspace takes along, with the default out of them. */
export interface TransferredEnvironments {
  environments: ProjectEnvironmentDefinition[]
  defaultEnvironmentId?: string
}

/** What the host is given of a workspace. `environments` count only when it creates the workspace. */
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
  /** The host's own id: another one when it already works in the same folder. */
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
export function transferredProject(project: Project): TransferredProject | null {
  return canTransferProject(project) ? copyOf(project) : null
}

/** Everything the host needs to own the environments of `project` from now on. */
export async function transferredEnvironments(
  project: Pick<Project, "id" | "defaultEnvironmentId">
): Promise<TransferredEnvironments | undefined> {
  const { environmentDefinition, listProjectEnvironments } =
    await import("@/lib/db/project-environments")
  const stored = await listProjectEnvironments(project.id)
  if (stored.length === 0) return undefined
  return {
    environments: stored.map(environmentDefinition),
    ...(stored.some((row) => row.id === project.defaultEnvironmentId && row.isEnabled)
      ? { defaultEnvironmentId: project.defaultEnvironmentId }
      : {}),
  }
}

/**
 * The copy a conversation continued on the host takes along: any
 * workspace but the Default one, which every device has already.
 */
export function handoffProject(project: Project): TransferredProject | null {
  return project.id === DEFAULT_PROJECT_ID ? null : copyOf(project)
}

function copyOf(project: Project): TransferredProject {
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
  }
}

function text(value: unknown, field: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new HostRequestInvalidError(`${field} is required`)
    return undefined
  }
  if (typeof value !== "string") throw new HostRequestInvalidError(`${field} must be a string`)
  const trimmed = value.trim()
  if (required && !trimmed) throw new HostRequestInvalidError(`${field} must not be empty`)
  if (trimmed.length > max) throw new HostRequestInvalidError(`${field} is longer than ${max}`)
  return trimmed || undefined
}

/** Check `project_mutate`'s arguments the way the host must: nothing is trusted. */
export function parseProjectMutate(raw: unknown): ProjectMutateArgs {
  const args = (raw ?? {}) as Record<string, unknown>
  if (args.operation !== "upsert") {
    throw new HostRequestInvalidError("operation must be upsert")
  }
  const operationId = text(args.operationId, "operationId", MAX_ID)!
  const project = (args.project ?? {}) as Record<string, unknown>
  const id = text(project.id, "project.id", MAX_ID)!
  if (id === DEFAULT_PROJECT_ID) {
    throw new HostRequestInvalidError("the Default workspace is each device's own and cannot move")
  }
  const name = text(project.name, "project.name", MAX_NAME)!
  const description = text(project.description, "project.description", MAX_DESCRIPTION, false)
  if (!Array.isArray(project.roots) || project.roots.length > MAX_ROOTS) {
    throw new HostRequestInvalidError(`project.roots must be a list of at most ${MAX_ROOTS}`)
  }
  const roots = project.roots.map((entry, index) => {
    const root = (entry ?? {}) as Record<string, unknown>
    const path = text(root.path, `project.roots[${index}].path`, MAX_PATH)!
    const label = text(root.label, `project.roots[${index}].label`, MAX_NAME, false)
    return { path, ...(label ? { label } : {}), isPrimary: root.isPrimary === true }
  })
  const repository = parseRepository(project.repository)
  const environments = parseEnvironments(id, project.environments, project.defaultEnvironmentId)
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

function parseEnvironments(
  projectId: string,
  raw: unknown,
  rawDefault: unknown
): TransferredEnvironments | undefined {
  const defaultEnvironmentId = text(rawDefault, "project.defaultEnvironmentId", MAX_ID, false)
  if (raw === undefined && defaultEnvironmentId === undefined) return undefined
  const environments = parseEnvironmentDefinitions(raw)
  for (const environment of environments) {
    if (environment.projectId !== projectId) {
      throw new HostRequestInvalidError(
        `environment ${environment.id} belongs to another workspace`
      )
    }
  }
  if (
    defaultEnvironmentId !== undefined &&
    !environments.some((row) => row.id === defaultEnvironmentId && row.isEnabled)
  ) {
    throw new HostRequestInvalidError(
      "project.defaultEnvironmentId must name an enabled one of project.environments"
    )
  }
  return { environments, ...(defaultEnvironmentId ? { defaultEnvironmentId } : {}) }
}

function parseRepository(raw: unknown): ProjectRepository | undefined {
  if (raw === undefined || raw === null) return undefined
  const repository = raw as Record<string, unknown>
  const remoteUrl = text(repository.remoteUrl, "project.repository.remoteUrl", MAX_PATH)!
  // Only the form a device records: https, no credential, nothing to normalize.
  if (repositoryRemoteUrl(remoteUrl) !== remoteUrl) {
    throw new HostRequestInvalidError(
      "project.repository.remoteUrl must be a credential-free https URL"
    )
  }
  const capturedAt = repository.capturedAt
  if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt)) {
    throw new HostRequestInvalidError("project.repository.capturedAt must be a number")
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
  return writeProject(project, store ?? (await loadProjectMutateStore()))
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
  const existingByRoot = primaryPath ? target.findByPrimaryRoot?.(primaryPath) : undefined
  if (existingByRoot) return { id: existingByRoot.id, created: false }
  await target.create(project)
  return { id: project.id, created: true }
}

/**
 * The environments go in before their workspace: until that exists nobody can
 * use them, and a resend after a stop between the two writes them again.
 */
async function storeEnvironments(project: TransferredProject): Promise<void> {
  if (!project.environments?.length) return
  const { EnvironmentInputError, insertProjectEnvironments } =
    await import("@/lib/db/project-environments")
  try {
    await insertProjectEnvironments(project.id, project.environments)
  } catch (error) {
    throw error instanceof EnvironmentInputError || error instanceof BootstrapAgentValidationError
      ? new HostRequestInvalidError(error.message)
      : error
  }
}

/** The live workspace that works in `path`. */
export function findProjectByRoot(projects: readonly Project[], path: string): Project | undefined {
  const normalized = stripTrailingSep(path.trim())
  return projects.find((project) => {
    if (project.isArchived) return false
    const rootPath = primaryRootOf(project)?.path
    return rootPath ? stripTrailingSep(rootPath.trim()) === normalized : false
  })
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
    findByPrimaryRoot: (path) => findProjectByRoot(useProjectStore.getState().projects, path),
    create: async (project) => {
      await storeEnvironments(project)
      await useProjectStore.getState().createProjectDurably({
        id: project.id,
        name: project.name,
        description: project.description,
        roots: rootsOf(project),
        ...(project.repository ? { repository: project.repository } : {}),
        ...(project.defaultEnvironmentId
          ? { defaultEnvironmentId: project.defaultEnvironmentId }
          : {}),
      })
    },
    update: (project) =>
      useProjectStore.getState().updateProjectDurably(project.id, {
        name: project.name,
        description: project.description,
        roots: rootsOf(project),
        // A copy without a repository says nothing about one: keep the host's.
        ...(project.repository ? { repository: project.repository } : {}),
      }),
  }
}
