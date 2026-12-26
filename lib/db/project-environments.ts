import { assertBootstrapEnvironment } from "@/lib/project-environment/bootstrap-agent"
import {
  assertRuntimeSelection,
  hostProcessConflictsWithIsolation,
} from "@/lib/project-environment/runtime-selection"
import { assertSetupReuse, canonicalJson } from "@/lib/project-environment/setup-reuse"
import type {
  ProjectEnvironment,
  ProjectEnvironmentPolicy,
  ProjectEnvironmentVersion,
  ProjectRuntimeSelection,
} from "@cognia/plugin-contract/types/project-environment"
import { getDb } from "./schema"

/**
 * Fill in the collections a stored row can be missing.
 *
 * Rows are read straight off Dexie with no schema validation, and the type
 * itself records that legacy definitions omit fields ("Legacy desktop
 * definitions omit this field" on `policy`). Every reader then indexed into
 * `variables` / `keyringReferences` / `actions` as if they were always there —
 * `Object.keys(undefined)` and `undefined.map` both throw, and in the settings
 * panel that threw during render and blanked the whole page.
 *
 * Hydrating on the way out means one fix covers the panel, the executor, the
 * resolver, and `assertEnvironmentBoundary` on the next save.
 */
export function hydrateProjectEnvironment(environment: ProjectEnvironment): ProjectEnvironment {
  return {
    ...withoutRetiredRuntimeFields(environment),
    setupScript: environment.setupScript ?? { default: "" },
    actions: environment.actions ?? [],
    variables: environment.variables ?? {},
    keyringReferences: environment.keyringReferences ?? [],
  }
}

/**
 * `browserSidecar` was a runtime toggle no driver ever honoured, and it is gone
 * from the selection and the spec. A row saved while it existed still carries
 * the key (`true`, or `undefined` once switched off), and the strict selection
 * check would refuse that row's next save or rollback, so reads drop it.
 */
function withoutRetiredRuntimeFields<T extends { runtime?: ProjectRuntimeSelection }>(row: T): T {
  if (!row.runtime || !Object.hasOwn(row.runtime, "browserSidecar")) return row
  const { browserSidecar: _retired, ...runtime } = row.runtime as ProjectRuntimeSelection & {
    browserSidecar?: unknown
  }
  return { ...row, runtime }
}

function assertEnvironmentBoundary(environment: ProjectEnvironment): void {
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

export async function putProjectEnvironment(environment: ProjectEnvironment): Promise<void> {
  assertEnvironmentBoundary(environment)
  // Only the definition being saved, not the version snapshots runs take: a
  // desktop ignores `hostProcess` and may still run a row stored before this.
  if (hostProcessConflictsWithIsolation(environment)) {
    throw new Error(
      "Project environment cannot require isolation and run as host processes on an always-on host"
    )
  }
  await getDb().projectEnvironments.put(environment)
}

export async function getProjectEnvironment(id: string): Promise<ProjectEnvironment | undefined> {
  const row = await getDb().projectEnvironments.get(id)
  return row ? hydrateProjectEnvironment(row) : undefined
}

export async function listProjectEnvironments(projectId: string): Promise<ProjectEnvironment[]> {
  const rows = await getDb().projectEnvironments.where("projectId").equals(projectId).toArray()
  return rows
    .map(hydrateProjectEnvironment)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
}

/**
 * The environment a run uses, out of its project's `environments`: the one it
 * names, else the project's default, else the first enabled one.
 *
 * A named environment that is gone or disabled is not replaced by another one,
 * and neither is a disabled default. Another environment can ask for the
 * opposite, such as running as host processes instead of in a container.
 */
export function pickProjectEnvironment(
  environments: readonly ProjectEnvironment[],
  choice: { named: string | undefined; defaultId: string | undefined }
): ProjectEnvironment | undefined {
  const byId = (id: string | undefined) => environments.find((environment) => environment.id === id)
  const chosen =
    choice.named !== undefined
      ? byId(choice.named)
      : (byId(choice.defaultId) ?? environments.find((environment) => environment.isEnabled))
  return chosen?.isEnabled ? chosen : undefined
}

export async function deleteProjectEnvironment(id: string): Promise<void> {
  await getDb().projectEnvironments.delete(id)
}

export async function updateProjectEnvironmentInitialization(
  id: string,
  lastInitialization: ProjectEnvironment["lastInitialization"],
  updatedAt: number
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.projectEnvironments, async () => {
    const environment = await db.projectEnvironments.get(id)
    if (!environment) return false
    const previous = environment.initializationHistory ?? []
    let initializationHistory = previous
    if (lastInitialization) {
      const cloned = structuredClone(lastInitialization)
      let matchIndex = -1
      if (cloned.attemptId && cloned.status !== "running") {
        for (let index = previous.length - 1; index >= 0; index -= 1) {
          const entry = previous[index]
          if (entry?.attemptId === cloned.attemptId && entry.status === "running") {
            matchIndex = index
            break
          }
        }
      }
      initializationHistory =
        matchIndex >= 0
          ? [...previous.slice(0, matchIndex), cloned, ...previous.slice(matchIndex + 1)].slice(
              -100
            )
          : [...previous, cloned].slice(-100)
    }
    return (
      (await db.projectEnvironments.update(id, {
        lastInitialization,
        initializationHistory,
        updatedAt,
      })) > 0
    )
  })
}

export async function createProjectEnvironmentVersion(
  environment: ProjectEnvironment,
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
      if (existing) return withoutRetiredRuntimeFields(existing)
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
  const row = await getDb().projectEnvironmentVersions.get(id)
  return row ? withoutRetiredRuntimeFields(row) : undefined
}

export async function listProjectEnvironmentVersions(
  environmentId: string
): Promise<ProjectEnvironmentVersion[]> {
  const rows = await getDb()
    .projectEnvironmentVersions.where("environmentId")
    .equals(environmentId)
    .toArray()
  return rows.map(withoutRetiredRuntimeFields).sort((a, b) => b.version - a.version)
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

/** Rollback is itself a new immutable version; historical rows never mutate. */
export async function rollbackProjectEnvironmentVersion(
  targetVersionId: string,
  createdAt = Date.now()
): Promise<ProjectEnvironmentVersion> {
  const target = await getProjectEnvironmentVersion(targetVersionId)
  if (!target) throw new Error(`Unknown project environment version: ${targetVersionId}`)
  return createProjectEnvironmentVersion(
    {
      id: target.environmentId,
      projectId: target.projectId,
      name: target.name,
      isEnabled: true,
      setupScript: structuredClone(target.setupScript),
      actions: structuredClone(target.actions),
      variables: structuredClone(target.variables),
      keyringReferences: structuredClone(target.keyringReferences),
      ...(target.runtime ? { runtime: structuredClone(target.runtime) } : {}),
      ...(target.setupReuse ? { setupReuse: structuredClone(target.setupReuse) } : {}),
      ...(target.bootstrapAgent ? { bootstrapAgent: structuredClone(target.bootstrapAgent) } : {}),
      createdAt: target.createdAt,
      updatedAt: createdAt,
    },
    structuredClone(target.policy),
    createdAt
  )
}
