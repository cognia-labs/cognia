import {
  assertBootstrapEnvironment,
  BootstrapAgentValidationError,
} from "@/lib/project-environment/bootstrap-agent"
import {
  assertRuntimeSelection,
  isolationRequired,
} from "@/lib/project-environment/runtime-selection"
import {
  assertSetupReuse,
  canonicalJson,
  latestSetupRun,
  type SetupPlace,
} from "@/lib/project-environment/setup-reuse"
import {
  chooseEnvironment,
  environmentWorkspaceOf,
  type ChosenEnvironment,
  type WorkspaceEnvironments,
} from "@/lib/project-environment/environment-choice"
import {
  ENVIRONMENT_FIELDS,
  environmentDifferences,
} from "@/lib/project-environment/environment-differences"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import type {
  EnvironmentChoice,
  ProjectEnvironment,
  ProjectEnvironmentPolicy,
  ProjectEnvironmentRun,
  ProjectEnvironmentVersion,
} from "@cognia/plugin-contract/types/project-environment"
import Dexie from "dexie"
import { getDb } from "./schema"
import { storedEnvironmentChoice } from "./environment-ownership-upgrade"
import { nextSyncStampInDb, recordTombstones } from "./tombstones"

/** A write that cannot be done as asked, whoever asked: the message says why. */
export class EnvironmentInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EnvironmentInputError"
  }
}

function assertEnvironmentBoundary(environment: ProjectEnvironmentDefinition): void {
  if (!environment.id || !environment.projectId || !environment.name.trim()) {
    throw new Error("Project environment requires id, projectId, and name")
  }

  const plainVariables = new Set(Object.keys(environment.variables))
  const keyringVariables = new Set<string>()
  for (const reference of environment.keyringReferences) {
    if (!reference.variable || !reference.keyringRef) {
      throw new Error("Project environment keyring references must be opaque non-empty ids")
    }
    if (plainVariables.has(reference.variable)) {
      throw new Error(
        `Environment variable ${reference.variable} cannot be plain and keyring-backed`
      )
    }
    if (keyringVariables.has(reference.variable)) {
      throw new Error(`Environment variable ${reference.variable} has duplicate keyring references`)
    }
    keyringVariables.add(reference.variable)
  }

  assertBootstrapEnvironment(environment)
  if (environment.runtime !== undefined) assertRuntimeSelection(environment.runtime)
  if (environment.setupReuse !== undefined) assertSetupReuse(environment.setupReuse)
}

/** What a person edits: everything but the fields a save stamps. */
export type ProjectEnvironmentDefinition = Omit<
  ProjectEnvironment,
  "revision" | "createdAt" | "updatedAt"
>

/** The definition a stored row holds, without what a save or a sync adds to it. */
export function environmentDefinition(row: ProjectEnvironment): ProjectEnvironmentDefinition {
  const definition = { id: row.id, projectId: row.projectId } as ProjectEnvironmentDefinition
  for (const field of ENVIRONMENT_FIELDS) {
    if (row[field] !== undefined) Object.assign(definition, { [field]: row[field] })
  }
  return definition
}

/**
 * What a device that is not the owner's learns of an environment: that it is
 * there and what it asks of the Host, never its scripts, values and secret names.
 */
export function environmentOutline(row: ProjectEnvironment): ProjectEnvironment {
  const { id, projectId, revision, name, isEnabled, runtime, createdAt, updatedAt } = row
  return {
    id,
    projectId,
    revision,
    name,
    isEnabled,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    ...(runtime ? { runtime } : {}),
    createdAt,
    updatedAt,
  }
}

interface EnvironmentWrite {
  /** The revision the edit started from; `null` for a new environment. */
  baseRevision: number | null
  /**
   * The written environment's own id makes it the project's default. Another
   * id, or `null` for none, says what follows it as the default, and means
   * nothing when it is not the default. Absent leaves the default alone, which
   * is refused when the write takes the current one away.
   */
  defaultEnvironmentId?: string | null
}

export interface SaveProjectEnvironmentInput extends EnvironmentWrite {
  environment: ProjectEnvironmentDefinition
}

export interface DeleteProjectEnvironmentInput extends EnvironmentWrite {
  projectId: string
  environmentId: string
}

export type EnvironmentWriteResult =
  | {
      ok: true
      /** As stored; `null` after a delete. */
      environment: ProjectEnvironment | null
      defaultEnvironmentId: string | null
    }
  /** Somebody saved in between. `current` is what is stored now, `null` when it was deleted. */
  | { ok: false; reason: "stale"; current: ProjectEnvironment | null }
  /** The write disables or deletes the default without naming the next one. */
  | { ok: false; reason: "default_required" }

/** Refuse a definition that cannot be saved, with an {@link EnvironmentInputError}. */
export function assertEnvironmentDefinition(definition: ProjectEnvironmentDefinition): void {
  try {
    assertEnvironmentBoundary(definition)
  } catch (cause) {
    // The editor words a bootstrap problem itself, by its code.
    if (cause instanceof BootstrapAgentValidationError) throw cause
    throw new EnvironmentInputError(cause instanceof Error ? cause.message : String(cause))
  }
  // Only the definition being saved, not the version snapshots runs take: a
  // row stored before this rule is refused where it runs.
  if (definition.runtime?.target.kind === "process" && isolationRequired(definition)) {
    throw new EnvironmentInputError(
      "Project environment cannot require isolation and run as a process of its Host"
    )
  }
}

/**
 * Save one environment, and with it the project's default, or change nothing.
 * The first environment of a project becomes its default. A definition that is
 * already stored as it is keeps its revision: saving it again, or resending a
 * save whose answer was lost, makes nobody else's edit stale.
 */
export async function saveProjectEnvironment(
  input: SaveProjectEnvironmentInput
): Promise<EnvironmentWriteResult> {
  const { environment: definition } = input
  assertEnvironmentDefinition(definition)
  return writeEnvironment(definition.projectId, definition.id, input, definition)
}

/**
 * Store the environments a workspace arrives with, all of them or none. For a
 * workspace this Host is about to create; one that exists keeps its own.
 */
export async function insertProjectEnvironments(
  projectId: string,
  definitions: readonly ProjectEnvironmentDefinition[]
): Promise<void> {
  definitions.forEach(assertEnvironmentDefinition)
  const db = getDb()
  await db.transaction("rw", db.projectEnvironments, db.syncTombstones, async () => {
    const taken = await db.projectEnvironments.bulkGet(definitions.map(({ id }) => id))
    const foreign = taken.find((row) => row !== undefined && row.projectId !== projectId)
    if (foreign) {
      throw new EnvironmentInputError(`Environment ${foreign.id} belongs to another project`)
    }
    const now = await nextSyncStampInDb(db, "projectEnvironments")
    await db.projectEnvironments.bulkPut(
      definitions.map((definition) => ({
        ...structuredClone(definition),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }))
    )
  })
}

/** Delete one environment and its recorded setups, or change nothing. */
export async function deleteProjectEnvironment(
  input: DeleteProjectEnvironmentInput
): Promise<EnvironmentWriteResult> {
  return writeEnvironment(input.projectId, input.environmentId, input, null)
}

async function writeEnvironment(
  projectId: string,
  environmentId: string,
  write: EnvironmentWrite,
  definition: ProjectEnvironmentDefinition | null
): Promise<EnvironmentWriteResult> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.projects,
    db.projectEnvironments,
    db.projectEnvironmentRuns,
    db.syncTombstones,
    async () => {
      const project = await db.projects.get(projectId)
      if (!project) throw new EnvironmentInputError(`Unknown project: ${projectId}`)
      const siblings = await db.projectEnvironments.where("projectId").equals(projectId).toArray()
      const current = await db.projectEnvironments.get(environmentId)
      if (current && current.projectId !== projectId) {
        throw new EnvironmentInputError(`Environment ${environmentId} belongs to another project`)
      }
      const unchanged = definition
        ? current !== undefined && environmentDifferences(current, definition).length === 0
        : current === undefined
      if (!unchanged && (current?.revision ?? null) !== write.baseRevision) {
        return { ok: false, reason: "stale", current: current ?? null }
      }

      // Paired devices follow this table by its stamps.
      const now = await nextSyncStampInDb(db, "projectEnvironments")
      const environment = unchanged
        ? (current ?? null)
        : definition && {
            ...structuredClone(definition),
            revision: (current?.revision ?? 0) + 1,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
          }
      const after = siblings.filter((sibling) => sibling.id !== environmentId)
      if (environment) after.push(environment)
      const enabled = (id: string) => after.some((row) => row.id === id && row.isEnabled)
      const previousDefault = project.defaultEnvironmentId ?? null
      const wasDefault = previousDefault === environmentId
      let nextDefault = previousDefault
      if (
        write.defaultEnvironmentId !== undefined &&
        (wasDefault || write.defaultEnvironmentId === environmentId)
      ) {
        nextDefault = write.defaultEnvironmentId
        if (nextDefault !== null && !enabled(nextDefault)) {
          throw new EnvironmentInputError(
            "The default must be an enabled environment of the project"
          )
        }
      } else if (wasDefault && !enabled(environmentId)) {
        return { ok: false, reason: "default_required" }
      } else if (previousDefault === null && siblings.length === 0 && environment?.isEnabled) {
        nextDefault = environment.id
      }

      if (environment && !unchanged) {
        await db.projectEnvironments.put(environment)
      } else if (!environment) {
        if (current) await recordTombstones("projectEnvironments", [environmentId], now)
        await db.projectEnvironments.delete(environmentId)
        await db.projectEnvironmentRuns.where("environmentId").equals(environmentId).delete()
      }
      if (nextDefault !== previousDefault) {
        await db.projects.update(projectId, {
          defaultEnvironmentId: nextDefault ?? undefined,
          updatedAt: new Date(),
        })
      }
      return { ok: true, environment, defaultEnvironmentId: nextDefault }
    }
  )
}

/**
 * Take over what the project's Host answered to a write sent there. This
 * device's rows are a copy of the Host's, so nothing is checked or stamped.
 */
export async function mirrorEnvironmentWrite(
  projectId: string,
  environmentId: string,
  result: EnvironmentWriteResult
): Promise<void> {
  if (!result.ok && result.reason !== "stale") return
  const stored = result.ok ? result.environment : result.current
  const db = getDb()
  await db.transaction(
    "rw",
    db.projects,
    db.projectEnvironments,
    db.projectEnvironmentRuns,
    async () => {
      if (stored) {
        // The stamp says that this is the Host's row (`runSyncHandler`).
        const mirrored = { ...stored, syncedFromHostAt: stored.updatedAt }
        await db.projectEnvironments.put(mirrored)
      } else {
        await db.projectEnvironments.delete(environmentId)
        await db.projectEnvironmentRuns.where("environmentId").equals(environmentId).delete()
      }
      if (result.ok) {
        await db.projects.update(projectId, {
          defaultEnvironmentId: result.defaultEnvironmentId ?? undefined,
        })
      }
    }
  )
}

export async function getProjectEnvironment(id: string): Promise<ProjectEnvironment | undefined> {
  return getDb().projectEnvironments.get(id)
}

export async function listProjectEnvironments(projectId: string): Promise<ProjectEnvironment[]> {
  const rows = await getDb().projectEnvironments.where("projectId").equals(projectId).toArray()
  return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
}

/** The rows this database holds for a workspace, with its default. */
export async function storedWorkspaceEnvironments(
  projectId: string
): Promise<WorkspaceEnvironments> {
  const db = getDb()
  return db.transaction("r", db.projects, db.projectEnvironments, async () => ({
    defaultEnvironmentId: (await db.projects.get(projectId))?.defaultEnvironmentId ?? null,
    environments: await listProjectEnvironments(projectId),
  }))
}

/** What `choice` stands for in a workspace of this database. */
export async function chosenEnvironment(
  projectId: string,
  choice: EnvironmentChoice | undefined
): Promise<ChosenEnvironment> {
  return chooseEnvironment(await storedWorkspaceEnvironments(projectId), choice)
}

/** The environment a conversation of this Host works in. */
export async function contextEnvironment(
  context: SessionExecutionContext | undefined
): Promise<ChosenEnvironment> {
  const projectId = environmentWorkspaceOf(context)
  return projectId
    ? chosenEnvironment(projectId, storedEnvironmentChoice(context))
    : { kind: "none" }
}

const MAX_RUNS_PER_ENVIRONMENT = 100

/** Keep one setup's record. Nothing is kept for an environment that is gone. */
export async function recordEnvironmentRun(run: ProjectEnvironmentRun): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.projectEnvironments, db.projectEnvironmentRuns, async () => {
    if (!(await db.projectEnvironments.get(run.environmentId))) return
    await db.projectEnvironmentRuns.put(run)
    const surplus = await db.projectEnvironmentRuns
      .where("[environmentId+startedAt]")
      .between([run.environmentId, Dexie.minKey], [run.environmentId, Dexie.maxKey])
      .reverse()
      .offset(MAX_RUNS_PER_ENVIRONMENT)
      .primaryKeys()
    if (surplus.length > 0) await db.projectEnvironmentRuns.bulkDelete(surplus)
  })
}

/** Each environment's last recorded setup in one place, by environment id. */
export async function lastEnvironmentRuns(
  projectId: string,
  place: SetupPlace
): Promise<Map<string, ProjectEnvironmentRun>> {
  const runs = await getDb().projectEnvironmentRuns.where("projectId").equals(projectId).toArray()
  const last = new Map<string, ProjectEnvironmentRun>()
  for (const id of new Set(runs.map((run) => run.environmentId))) {
    const run = latestSetupRun(
      runs.filter((candidate) => candidate.environmentId === id),
      place
    )
    if (run) last.set(id, run)
  }
  return last
}

/** An environment's recorded setups, newest first. */
export async function listEnvironmentRuns(environmentId: string): Promise<ProjectEnvironmentRun[]> {
  return getDb()
    .projectEnvironmentRuns.where("[environmentId+startedAt]")
    .between([environmentId, Dexie.minKey], [environmentId, Dexie.maxKey])
    .reverse()
    .toArray()
}

export async function createProjectEnvironmentVersion(
  environment: ProjectEnvironmentDefinition,
  policy: ProjectEnvironmentPolicy,
  createdAt = Date.now(),
  idempotencyKey?: string
): Promise<ProjectEnvironmentVersion> {
  assertEnvironmentBoundary(environment)
  const db = getDb()
  return db.transaction("rw", db.projectEnvironmentVersions, async () => {
    const materializedId = idempotencyKey
      ? `${environment.id}:materialized:${idempotencyKey}`
      : undefined
    if (materializedId) {
      const existing = await db.projectEnvironmentVersions.get(materializedId)
      if (existing) return existing
    }
    const last = await db.projectEnvironmentVersions
      .where("[environmentId+version]")
      .between([environment.id, -Infinity], [environment.id, Infinity])
      .last()
    const version = (last?.version ?? 0) + 1
    const row: ProjectEnvironmentVersion = {
      id: materializedId ?? `${environment.id}:v${version}`,
      environmentId: environment.id,
      projectId: environment.projectId,
      version,
      name: environment.name,
      setupScript: structuredClone(environment.setupScript),
      actions: structuredClone(environment.actions),
      variables: structuredClone(environment.variables),
      keyringReferences: structuredClone(environment.keyringReferences),
      policy: structuredClone(policy),
      // Spread only when set: a project that never opted in snapshots exactly as before.
      ...(environment.runtime ? { runtime: structuredClone(environment.runtime) } : {}),
      ...(environment.setupReuse ? { setupReuse: structuredClone(environment.setupReuse) } : {}),
      ...(environment.bootstrapAgent
        ? { bootstrapAgent: structuredClone(environment.bootstrapAgent) }
        : {}),
      createdAt,
    }
    await db.projectEnvironmentVersions.add(row)
    return row
  })
}

export async function getProjectEnvironmentVersion(
  id: string
): Promise<ProjectEnvironmentVersion | undefined> {
  return getDb().projectEnvironmentVersions.get(id)
}

export async function listProjectEnvironmentVersions(
  environmentId: string
): Promise<ProjectEnvironmentVersion[]> {
  const rows = await getDb()
    .projectEnvironmentVersions.where("environmentId")
    .equals(environmentId)
    .toArray()
  return rows.sort((a, b) => b.version - a.version)
}

export function compareProjectEnvironmentVersions(
  left: ProjectEnvironmentVersion,
  right: ProjectEnvironmentVersion
): Array<{ field: string; before: unknown; after: unknown }> {
  if (left.environmentId !== right.environmentId) {
    throw new Error("Project environment versions must belong to the same environment")
  }
  const fields = [
    "name",
    "setupScript",
    "actions",
    "variables",
    "keyringReferences",
    "policy",
    "runtime",
    "setupReuse",
    "bootstrapAgent",
  ] as const
  return fields.flatMap((field) =>
    JSON.stringify(left[field]) === JSON.stringify(right[field])
      ? []
      : [{ field, before: left[field], after: right[field] }]
  )
}

/** Every field a version snapshots from its environment (see `createProjectEnvironmentVersion`). */
const VERSIONED_ENVIRONMENT_FIELDS = [
  "name",
  "setupScript",
  "actions",
  "variables",
  "keyringReferences",
  "runtime",
  "setupReuse",
  "bootstrapAgent",
] as const

/**
 * Whether `version` still snapshots `environment` as it stands, with `policy`
 * as the policy a new version would be given. A binding that reuses a version
 * whose source has since changed pins a team to a definition nobody sees in
 * settings any more, so a divergence means "snapshot again", not "reuse".
 */
export function versionMatchesEnvironment(
  version: ProjectEnvironmentVersion,
  environment: ProjectEnvironment,
  policy: ProjectEnvironmentPolicy
): boolean {
  if (version.environmentId !== environment.id) return false
  const same = (left: unknown, right: unknown) =>
    canonicalJson(left ?? null) === canonicalJson(right ?? null)
  return (
    VERSIONED_ENVIRONMENT_FIELDS.every((field) => same(version[field], environment[field])) &&
    same(version.policy, policy)
  )
}

/** The environment as a version holds it, with every field the version kept. */
export function environmentOfVersion(
  version: ProjectEnvironmentVersion,
  updatedAt = version.createdAt
): ProjectEnvironment {
  const {
    id: _versionId,
    environmentId,
    version: _number,
    ...definition
  } = structuredClone(version)
  // A frozen version is never saved back, so it stands at no revision.
  return { ...definition, id: environmentId, isEnabled: true, revision: 0, updatedAt }
}

/** Rollback is itself a new immutable version; historical rows never mutate. */
export async function rollbackProjectEnvironmentVersion(
  targetVersionId: string,
  createdAt = Date.now()
): Promise<ProjectEnvironmentVersion> {
  const target = await getProjectEnvironmentVersion(targetVersionId)
  if (!target) throw new Error(`Unknown project environment version: ${targetVersionId}`)
  return createProjectEnvironmentVersion(
    environmentOfVersion(target, createdAt),
    structuredClone(target.policy),
    createdAt
  )
}
