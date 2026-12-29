/**
 * Placing one run in its project's runtime environment (ADR-0182).
 *
 * The one call a surface makes before it starts an external agent. It asks
 * `decideRunPlace` where the run goes on this Host. For a sandbox it gathers
 * what resolution needs (the effective catalog, what the repository declares,
 * and the approval that applies), resolves a spec, turns it into a placement,
 * and parks that placement for the spawn to pick up.
 *
 * # A process of the Host costs nothing
 *
 * A run that is one returns `off` before the catalog, a file or an approval is
 * read, and sends no `sandbox` field on the spawn.
 *
 * # Why the outcome is remembered
 *
 * `registerSpawnPlacement` persists across spawns until the next resolution.
 * The *reason* a run was not placed also outlives the spawn: the manager has to refuse
 * a connect whose environment was refused, and the UI has to say why a run
 * that did start is running unsandboxed. So the outcome is recorded per agent
 * and read back by both.
 *
 * # Which approval counts
 *
 * The Host's ledger is the authority that admission checks, so it is asked
 * first. A device approval (ADR-0147) is accepted only on a Host that is not
 * multi-tenant: on a shared Host, one tenant's device saying "I approve this
 * image" would be a grant nobody with authority over the workspace ever made.
 */

import { loggers } from "@cognia/logging"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import type { ApprovedEnvironmentDeclaration } from "@/lib/workspace/approvals"
import { builtEnvironmentDeclaration } from "@/lib/project-environment/devcontainer"
import {
  declarationReader,
  fetchEnvironmentCatalog,
  isPoolDisabled,
  environmentBuildGet,
  type EnvironmentBuildRecord,
  type ApprovalRecord,
  type DeclarationReadResult,
  type DriverStatus,
} from "@/lib/project-environment/environment-client"
import {
  EnvironmentUnavailableError,
  usableEnvironment,
} from "@/lib/project-environment/environment-choice"
import { captureEnvironmentHostRoute } from "@/lib/project-environment/host-route"
import { readEnvironmentDeclaration } from "@/lib/project-environment/read-environment-declaration"
import type { EnvironmentDeclarationVerdict } from "@/lib/project-environment/read-environment-declaration"
import {
  deviceApprovalView,
  resolveEnvironmentSpec,
  type EnvironmentApprovalView,
  type EnvironmentRefusalCode,
  type ResolutionSurface,
} from "@/lib/project-environment/resolve-environment-spec"
import {
  approvalKeyFor,
  evaluateWorkspaceConfig,
  type WorkspaceConfigVerdict,
} from "@/lib/project-environment/workspace-config-trust"
import {
  decideRunPlace,
  FOLLOWS_HOST,
  type RunHost,
  type RunPlace,
  type RunPlaceInput,
} from "@/lib/project-environment/runtime-selection"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { EnvironmentCatalogView, SizeClassView } from "@/types/sandbox/environment-catalog"

import { sandboxPlacementFrom, type SandboxPlacementOutcome } from "./environment-placement"
import { currentRunHost } from "./run-host"
import type { RemoteWorkspaceRequest, RemoteWorkspaceResult } from "./remote-workspace"
import {
  chooseSandboxTarget,
  sandboxDrivers,
  type SandboxStartDemand,
  type SandboxTargetChoice,
} from "./sandbox-target"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  forgetSpawnPlacementDecision,
  placementDirectory,
  placementIdentity,
  recordSpawnPlacementDecision,
  spawnedPlacementDigest,
  spawnedPlacementDigestIn,
  spawnOriginFor,
} from "./spawn-placement-registry"

const log = loggers.agent.child("run-environment")

export interface RunEnvironmentRequest {
  /** The `ExternalAgentSpawnConfig.id` the placement will be attached to. */
  agentId: string
  projectId: string
  /** The session's choice (`SessionExecutionContext.environment`). Absent: the project's default. */
  environment?: EnvironmentChoice
  /** The workspace, for the trust gate and the device-approval key. */
  project: Pick<Project, "roots"> | null | undefined
  /** The run's execution root — the branch the run is actually on. */
  executionRoot: string | null | undefined
  /** The directory the agent works in, when it is not the execution root. */
  workingDirectory?: string
  surface: ResolutionSurface
  /** The checkout's coordinates. Absent outside a repository. */
  repository?: { remote: string; commitSha: string }
  /**
   * The run can execute only on the Host's local driver: the container shell
   * tier, which no remote provider runs (`chooseSandboxTarget`'s `localOnly`).
   */
  requiresLocalDriver?: boolean
}

/**
 * Everything this module reads from outside itself.
 *
 * Injected rather than imported so the composition above is a table test, and
 * so the off path can be *proven* to call none of them.
 */
export interface RunEnvironmentSources {
  /**
   * The runtime selection and execution policy of the chosen environment.
   * Rejects with `EnvironmentUnavailableError` when that one cannot be used.
   */
  selection: (projectId: string, environment?: EnvironmentChoice) => Promise<RunPlaceInput>
  /** The Host the run is on. It may have to read the catalog to know. */
  host: (catalog: () => Promise<EnvironmentCatalogView>) => Promise<RunHost>
  catalog: () => Promise<EnvironmentCatalogView>
  /** Every declaration file under the execution root, unparsed. */
  declarationFiles: (root: string) => Promise<DeclarationReadResult>
  workspaceConfig: (
    request: RunEnvironmentRequest,
    readFile: (root: string, relPath: string, maxBytes: number) => Promise<string>
  ) => Promise<WorkspaceConfigVerdict>
  restricted: (request: RunEnvironmentRequest) => Promise<boolean>
  /** The Host's approval ledger for this project. */
  serverApprovals: (projectId: string) => Promise<ApprovalRecord[]>
  buildRecord?: (projectId: string, buildKey: string) => Promise<EnvironmentBuildRecord | undefined>
  /** The device approval (ADR-0147) recorded against the workspace's primary root. */
  deviceApproval: (approvalKey: string) => Promise<ApprovedEnvironmentDeclaration | undefined>
  /** The checkout's git coordinates (remote + HEAD SHA) for repository-declared environments (FE01). */
  repositoryCoordinates?: (
    root: string
  ) => Promise<{ remote: string; commitSha: string } | undefined>
  /**
   * The Host's driver status, for its provider set (ADR-0221). Absent: the
   * Host's only driver places every run, as before remote providers.
   */
  driverStatus?: () => Promise<DriverStatus>
  /** The clone a remote provider runs (ADR-0221). Required to place remotely. */
  remoteWorkspace?: (request: RemoteWorkspaceRequest) => Promise<RemoteWorkspaceResult>
}

/** A catalog that admits nothing, for a Host that could not be read. */
function unreadableCatalog(): EnvironmentCatalogView {
  return {
    poolEnabled: false,
    multiTenant: false,
    floor: "container",
    entries: [],
    rejected: [],
    sizeClasses: [],
    egressPresets: [],
  }
}

/**
 * The approval that applies, from whichever authority may give it.
 *
 * `undefined` means nobody approved this declaration, which the resolver turns
 * into `environment_approval_pending` (unattended) or a notice plus the
 * deployment default (interactive).
 */
export async function applicableApproval(
  request: RunEnvironmentRequest,
  declaration: EnvironmentDeclarationVerdict,
  catalog: EnvironmentCatalogView,
  sources: RunEnvironmentSources
): Promise<EnvironmentApprovalView | undefined> {
  if (declaration.kind !== "declared") return undefined
  const declared = declaration.declaration

  const records = await sources.serverApprovals(request.projectId).catch(() => [])
  const server = records.find(
    (record) =>
      record.revokedAt === undefined &&
      record.declarationDigest === declaration.digest &&
      record.path === declared.path &&
      (declared.build ? record.buildKey !== undefined : record.resolvedImage !== undefined)
  )
  if (server?.buildKey && declared.build) {
    const record = await sources
      .buildRecord?.(request.projectId, server.buildKey)
      .catch(() => undefined)
    if (
      !record ||
      record.projectId !== request.projectId ||
      record.buildKey !== server.buildKey ||
      record.declarationDigest !== declaration.digest ||
      record.declarationPath !== declared.path ||
      record.commitSha !== request.repository?.commitSha.toLowerCase()
    )
      return undefined
    const effective = builtEnvironmentDeclaration(record.runtimeConfiguration, declared)
    if (!effective.ok) return undefined
    return {
      ref: server.id,
      declarationDigest: server.declarationDigest,
      file: declared.file,
      path: server.path,
      builtImage: { kind: "build", buildKey: record.buildKey, imageId: record.imageId },
      buildCommitSha: record.commitSha,
      runtimeDeclaration: effective.declaration,
    }
  }
  if (server?.resolvedImage) {
    return {
      ref: server.id,
      declarationDigest: server.declarationDigest,
      file: declared.file,
      path: server.path,
      resolvedImage: server.resolvedImage,
    }
  }

  // A device cannot approve an image on a Host several tenants share.
  if (catalog.multiTenant) return undefined
  // Resolve the approval key against the active execution root (so secondary
  // roots in a multi-root workspace look up their own device approval rather
  // than always looking up primaryRootOf, fixing FE03).
  const matchedRoot =
    request.executionRoot && request.project?.roots?.length
      ? request.project.roots.find((root) => {
          const normRoot = root.path.replace(/\\/g, "/").replace(/\/+$/, "")
          const normExec = request.executionRoot!.replace(/\\/g, "/").replace(/\/+$/, "")
          return normExec === normRoot || normExec.startsWith(`${normRoot}/`)
        })
      : undefined
  const key = matchedRoot?.path ?? approvalKeyFor(request.project)
  if (!key) return undefined
  const device = await sources.deviceApproval(key).catch(() => undefined)
  // Whether the row still matches the declaration is the resolver's check
  // (`approvalMatches`), so a stale row is passed through and judged there —
  // and becomes the "changed since you approved it" notice rather than
  // vanishing here without a word.
  return deviceApprovalView(key, device)
}

/**
 * The container shell runs in a sandbox whatever else the project's work does:
 * whoever turned it on for a conversation asked for that, so it has no process
 * of the Host to go on in.
 */
function sandboxFor(request: RunEnvironmentRequest, place: RunPlace): RunPlace {
  if (!request.requiresLocalDriver || place.kind === "refused") return place
  const target = place.kind === "sandbox" ? place.target : ({ kind: "auto" } as const)
  return { kind: "sandbox", target, required: true }
}

/** Resolve and decide, reading only from `sources`. Registers nothing. */
export async function prepareRunEnvironment(
  request: RunEnvironmentRequest,
  sources: RunEnvironmentSources
): Promise<SandboxPlacementOutcome> {
  let project: RunPlaceInput
  try {
    project = await sources.selection(request.projectId, request.environment)
  } catch (error) {
    if (!(error instanceof EnvironmentUnavailableError)) throw error
    const { environmentId, reason, name } = error.choice
    return {
      kind: "refused",
      code: "environment_unavailable",
      detail: { reason, environment: name ?? environmentId },
      notices: [],
    }
  }
  let reading: Promise<EnvironmentCatalogView> | undefined
  const readCatalog = () => (reading ??= sources.catalog())
  const place = sandboxFor(request, decideRunPlace(project, await sources.host(readCatalog)))
  if (place.kind === "process") return { kind: "off" }
  if (place.kind === "refused") return { ...place, notices: [] }

  let catalog: EnvironmentCatalogView
  try {
    catalog = await readCatalog()
  } catch (error) {
    if (isPoolDisabled(error)) {
      // The deployment never opened the pool. `poolEnabled: false` is the
      // resolver's own vocabulary for that, so it decides fall-back-or-refuse
      // by the same rule as every other caller.
      catalog = unreadableCatalog()
    } else if (place.required) {
      return { kind: "refused", code: "environment_catalog_unreadable", notices: [] }
    } else {
      return { kind: "fallback", code: "sandbox_fallback_catalog_unreadable", notices: [] }
    }
  }

  const root = request.executionRoot?.trim()
  let declaration: EnvironmentDeclarationVerdict = { kind: "absent" }
  let approvedWorkspaceConfigDigest: string | undefined
  if (root && catalog.poolEnabled && (await sources.restricted(request))) {
    // Nothing in an untrusted checkout is read, its declaration files included.
    declaration = { kind: "restricted" }
  } else if (root && catalog.poolEnabled) {
    // An unreadable checkout is not an empty declaration. Propagate the Host
    // error so readiness cannot silently start the deployment's default image.
    const files = await sources.declarationFiles(root)
    const readFile = declarationReader(files)
    const workspaceConfig = await sources.workspaceConfig(request, readFile)
    declaration = await readEnvironmentDeclaration(
      { root, workspaceConfig, restricted: false },
      { readFile }
    )
    // Only an APPROVED workspace.json may name setup that runs in the sandbox.
    // An unapproved one is read for its environment block and nothing else.
    if (workspaceConfig.kind === "approved") {
      approvedWorkspaceConfigDigest = workspaceConfig.digest
    }
  }

  const approval = await applicableApproval(request, declaration, catalog, sources)

  // Always resolve git repository coordinates when a repository declaration is
  // present and the caller did not supply them (FE01), so `devcontainer.json` /
  // `workspace.json` environments never silently fail version/commit checks in
  // real runs while Settings preview showed Ready & Placed.
  const repository =
    request.repository ??
    (root && declaration.kind === "declared" && sources.repositoryCoordinates
      ? await sources.repositoryCoordinates(root).catch(() => undefined)
      : undefined)

  const resolution = await resolveEnvironmentSpec({
    projectId: request.projectId,
    runtime: project.runtime ?? FOLLOWS_HOST,
    policy: project.policy,
    required: place.required,
    catalog,
    surface: request.surface,
    declaration,
    ...(approval ? { approval } : {}),
    ...(repository ? { repository } : {}),
    ...(approvedWorkspaceConfigDigest
      ? { workspaceConfigDigest: approvedWorkspaceConfigDigest }
      : {}),
  })

  return placeOnTarget(
    sandboxPlacementFrom(resolution, place.required),
    place,
    request,
    sources,
    catalog.sizeClasses
  )
}

/**
 * What a placed start asks a ledger for: one instance of its spec's size
 * class, in the band its person hold puts it in (ADR-0269). `undefined` when
 * the catalog does not list the class, so capacity plays no part.
 */
function startDemand(
  sizeClassId: string,
  sizeClasses: readonly SizeClassView[],
  agentId: string
): SandboxStartDemand | undefined {
  const size = sizeClasses.find((candidate) => candidate.id === sizeClassId)
  if (!size) return undefined
  return {
    resources: {
      cpuMillis: size.cpuMillis,
      memoryMib: size.memoryMib,
      ephemeralStorageMib: size.ephemeralStorageMib,
      volumeMib: size.volumeMib,
      instances: 1,
    },
    origin: spawnOriginFor(agentId),
  }
}

/**
 * Whether the run works in a copy of its project other than the project's own
 * folder, such as a worktree. A remote sandbox then gets a clone and a branch of
 * its own too: two copies that ran in one clone would overwrite each other,
 * and nothing makes them wait for each other here.
 */
function hasOwnWorkingCopy(
  request: Pick<RunEnvironmentRequest, "project" | "executionRoot">
): boolean {
  const root = request.project && primaryRootOf(request.project)?.path
  return !!root && placementDirectory(root) !== placementDirectory(request.executionRoot)
}

/**
 * Send a placed spawn to the driver its target picks (ADR-0221 D9), and give a
 * remote one its workspace.
 *
 * A Host whose driver status cannot be read is not guessed at: the placement
 * goes where the target says, and its router decides.
 *
 * `sizeClasses` (the catalog's) price the start, so `auto` can prefer the
 * member with room for it now (ADR-0269 C7).
 */
export async function placeOnTarget(
  outcome: SandboxPlacementOutcome,
  place: Extract<RunPlace, { kind: "sandbox" }>,
  request: Pick<
    RunEnvironmentRequest,
    "agentId" | "executionRoot" | "requiresLocalDriver" | "project"
  >,
  sources: Pick<RunEnvironmentSources, "driverStatus" | "remoteWorkspace">,
  sizeClasses: readonly SizeClassView[] = []
): Promise<SandboxPlacementOutcome> {
  if (outcome.kind !== "placed") return outcome
  const { target } = place
  const { spec } = outcome.placement
  const localOnly = request.requiresLocalDriver === true
  const status = await sources.driverStatus?.().catch(() => undefined)
  let choice: SandboxTargetChoice
  if (status) {
    choice = chooseSandboxTarget({
      target,
      drivers: sandboxDrivers(status),
      minimum: spec.isolation.minimum,
      builtImage: spec.image.kind === "build",
      localOnly,
      demand: startDemand(spec.sizeClassId, sizeClasses, request.agentId),
    })
  } else if (target.kind === "provider") {
    const { providerId } = target
    choice = localOnly
      ? {
          kind: "unavailable",
          code: "sandbox_task_shell_remote_unsupported",
          detail: { providerId, provider: providerId },
        }
      : { kind: "remote", providerId, reason: "requested" }
  } else {
    return outcome
  }

  switch (choice.kind) {
    case "local":
      return { ...outcome, target: choice }
    case "unavailable":
      if (!place.required) {
        return {
          kind: "fallback",
          code: "sandbox_fallback_provider_unavailable",
          notices: outcome.notices,
        }
      }
      return { kind: "refused", code: choice.code, detail: choice.detail, notices: outcome.notices }
    case "remote": {
      const workspace = sources.remoteWorkspace
        ? await sources.remoteWorkspace({
            root: request.executionRoot,
            agentId: request.agentId,
            ownCopy: hasOwnWorkingCopy(request),
          })
        : ({
            ok: false,
            code: "sandbox_workspace_remote_required",
            detail: { reason: "no_checkout" },
          } as const)
      if (!workspace.ok) {
        return {
          kind: "refused",
          code: workspace.code,
          detail: workspace.detail,
          notices: outcome.notices,
        }
      }
      return {
        ...outcome,
        placement: {
          ...outcome.placement,
          provider: choice.providerId,
          workspace: workspace.source,
        },
        target: choice,
      }
    }
  }
}

/**
 * The last outcome per agent and directory; a run without one is under `""`.
 *
 * Separate from the placement registry because off, fallback and refused
 * outcomes also need to remain readable without granting a spawn placement.
 */
const outcomes = new Map<string, Map<string, SandboxPlacementOutcome>>()
/** Each agent's newest outcome, whatever its directory. */
const latestOutcomes = new Map<string, SandboxPlacementOutcome>()
const preparations = new Map<string, symbol>()
const listeners = new Set<(agentId: string) => void>()

export function recordRunEnvironmentOutcome(
  agentId: string,
  outcome: SandboxPlacementOutcome,
  directory?: string | null
): void {
  const byDirectory = outcomes.get(agentId) ?? new Map<string, SandboxPlacementOutcome>()
  byDirectory.set(placementDirectory(directory), outcome)
  outcomes.set(agentId, byDirectory)
  latestOutcomes.set(agentId, outcome)
  for (const listener of listeners) listener(agentId)
}

/**
 * The newest outcome of `agentId`, or with a `directory` the one of its run
 * there (`null`: of its run without a directory).
 */
export function runEnvironmentOutcome(
  agentId: string,
  directory?: string | null
): SandboxPlacementOutcome | undefined {
  return directory === undefined
    ? latestOutcomes.get(agentId)
    : outcomes.get(agentId)?.get(placementDirectory(directory))
}

/** Record that `agentId`'s run in `directory` works on the host, with nothing to resolve. */
export function recordHostRun(agentId: string, directory: string | undefined): void {
  recordSpawnPlacementDecision(agentId, directory, null)
  recordRunEnvironmentOutcome(agentId, { kind: "off" }, directory)
}

// Another Host resolves its own environments: nothing the previous one
// answered describes a run there.
subscribeActiveRemoteTransport(() => {
  const agentIds = [...latestOutcomes.keys()]
  outcomes.clear()
  latestOutcomes.clear()
  for (const agentId of agentIds) for (const listener of listeners) listener(agentId)
})

/** Be told when an agent's outcome changes. Returns an unsubscribe. */
export function onRunEnvironmentOutcome(listener: (agentId: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function __resetRunEnvironmentForTests(): void {
  preparations.clear()
  outcomes.clear()
  latestOutcomes.clear()
  listeners.clear()
}

/**
 * Resolve, park the placement, and remember the outcome.
 *
 * The one entry point for a surface about to start an agent. The decision is
 * kept for the directory the agent works in: `withSpawnPlacement` attaches a
 * `placed` one to every spawn there, and every other outcome is recorded as
 * unplaced, so a refused run cannot inherit an earlier resolution's authority
 * and a run on the host cannot inherit another directory's sandbox.
 *
 * Only the newest resolution of a directory counts, and only on the Host it
 * was asked of: an older one, or one the Host was switched away from, rejects
 * with an `AbortError` and records nothing.
 */
export async function placeAgentRun(
  request: RunEnvironmentRequest,
  sources: RunEnvironmentSources = defaultRunEnvironmentSources()
): Promise<SandboxPlacementOutcome> {
  const { agentId } = request
  const directory = placementDirectory(request.workingDirectory ?? request.executionRoot)
  const prepKey = `${agentId}\0${directory}`
  const preparation = Symbol(prepKey)
  preparations.set(prepKey, preparation)
  const route = captureEnvironmentHostRoute()
  const superseded = () => preparations.get(prepKey) !== preparation || !route.isCurrent()
  try {
    const outcome = await prepareRunEnvironment(request, sources)
    if (outcome.kind === "placed") {
      // Listening has to begin before the spawn. A run does not depend on it.
      await import("./run-result")
        .then(({ watchPlacements }) => watchPlacements())
        .catch((error: unknown) => log.warn("Sandbox placements are not being kept", { error }))
    }
    if (superseded()) {
      throw new DOMException("Environment preparation was superseded", "AbortError")
    }
    recordSpawnPlacementDecision(
      agentId,
      directory,
      outcome.kind === "placed" ? outcome.placement : null
    )
    recordRunEnvironmentOutcome(agentId, outcome, directory)
    return outcome
  } catch (cause) {
    // An old failure must not remove a newer run's placement, and the caller
    // must not continue connecting with a superseded resolution.
    if (superseded()) {
      throw new DOMException("Environment preparation was superseded", "AbortError")
    }
    outcomes.get(agentId)?.delete(directory)
    latestOutcomes.delete(agentId)
    forgetSpawnPlacementDecision(agentId, directory)
    throw cause
  } finally {
    route.release()
    if (preparations.get(prepKey) === preparation) preparations.delete(prepKey)
  }
}

/**
 * The real sources.
 *
 * Every import is dynamic, so a caller on the off path never loads the Host
 * client, Dexie or the filesystem bridge: `selection` is reached first and
 * short-circuits before any of the others is called.
 */
export function defaultRunEnvironmentSources(): RunEnvironmentSources {
  return {
    buildRecord: async (projectId, buildKey) =>
      (await environmentBuildGet({ projectId, buildKey })).record,
    host: currentRunHost,
    selection: async (projectId, choice) => {
      const { workspaceEnvironmentChoice } = await import("@/lib/workspace/environment-source")
      const environment = usableEnvironment(await workspaceEnvironmentChoice(projectId, choice))
      return { runtime: environment?.runtime, policy: environment?.policy }
    },
    catalog: () => fetchEnvironmentCatalog(),
    declarationFiles: async (root) => {
      const { environmentDeclarationRead } =
        await import("@/lib/project-environment/environment-client")
      return environmentDeclarationRead(root)
    },
    workspaceConfig: (request, readFile) =>
      evaluateWorkspaceConfig(
        {
          configRoot: request.executionRoot,
          project: request.project,
        },
        { readFile }
      ),
    restricted: async (request) => {
      const { isWorkspaceRestricted } = await import("@/lib/workspace/trust-gate")
      return isWorkspaceRestricted(request.project).catch(() => true)
    },
    serverApprovals: async (projectId) => {
      const { fetchEnvironmentApprovals } =
        await import("@/lib/project-environment/environment-client")
      return fetchEnvironmentApprovals(projectId)
    },
    deviceApproval: async (approvalKey) => {
      const { getWorkspaceApproval } = await import("@/lib/workspace/approvals")
      return (await getWorkspaceApproval(approvalKey))?.approvedEnvironment
    },
    repositoryCoordinates: (root) => readRepositoryCoordinates(root),
    driverStatus: async () => {
      const { environmentDriverStatus } =
        await import("@/lib/project-environment/environment-client")
      return environmentDriverStatus()
    },
    remoteWorkspace: async (request) => {
      const [{ remoteWorkspaceSource }, git] = await Promise.all([
        import("./remote-workspace"),
        import("@/lib/git/commands"),
      ])
      return remoteWorkspaceSource(request, {
        remotes: git.gitRemotes,
        status: git.gitStatus,
        defaultBranch: git.gitDefaultBranch,
      })
    },
  }
}

/**
 * The spec an outcome places an agent in, `null` for the host.
 *
 * `off` and `fallback` both run on the host; `refused` runs nowhere, and is
 * reported as the host too because nothing that is running can match it.
 */
export function placementDigestOf(outcome: SandboxPlacementOutcome): string | null {
  return outcome.kind === "placed" ? placementIdentity(outcome.placement) : null
}

/**
 * Whether a running agent process was started somewhere other than where
 * `outcome` puts it.
 *
 * A project whose environment changed while its agent kept running would
 * otherwise go on running the old image — or on the host after the project
 * asked for a sandbox. The process that works in `executionRoot` is the one
 * compared, so runs of one agent in two directories do not restart each
 * other's. A process with no spawn record was started before the feature was
 * used in this realm, which means on the host.
 */
export function agentNeedsRespawn(
  agentId: string,
  outcome: SandboxPlacementOutcome,
  executionRoot?: string | null
): boolean {
  const target = placementDigestOf(outcome)
  const running = executionRoot?.trim()
    ? spawnedPlacementDigestIn(agentId, executionRoot)
    : undefined
  return (running === undefined ? (spawnedPlacementDigest(agentId) ?? null) : running) !== target
}

/**
 * A connect refused because its runtime environment could not be placed.
 *
 * Carries the code so a surface can localize it and a log can be specific;
 * `message` is already localized because it is what the user reads when the
 * manager surfaces a failed connect.
 */
export class RunEnvironmentRefusedError extends Error {
  readonly code: EnvironmentRefusalCode
  readonly detail?: Record<string, string | number | boolean>

  constructor(
    code: EnvironmentRefusalCode,
    message: string,
    detail?: Record<string, string | number | boolean>
  ) {
    super(message)
    this.name = "RunEnvironmentRefusedError"
    this.code = code
    if (detail) this.detail = detail
  }
}

/**
 * Stop a connect whose environment was refused.
 *
 * The refusal happened during resolution, before any process existed. Letting
 * the connect proceed would start the agent on the ordinary path — which is
 * precisely what the refusal said must not happen, since a refusal is only
 * ever raised when running unsandboxed would silently do less than was asked
 *.
 *
 * `off`, `fallback` and `placed` all proceed: the first two by design, the
 * third because the placement is already parked for the spawn.
 */
export async function assertRunEnvironmentPlaced(
  agentId: string,
  directory?: string
): Promise<void> {
  const outcome = runEnvironmentOutcome(agentId, directory ?? null)
  if (outcome?.kind !== "refused") return
  // The refusal is raised whether or not it could be worded. A failure to
  // load the message bundle that escaped here would reach the manager as a
  // `TypeError`, which it would retry and report as a connection problem —
  // turning a decision about this project into an unexplained failure.
  const message = await import("./environment-outcome-message")
    .then((module) => module.outcomeMessage(outcome))
    .catch(() => undefined)
  throw new RunEnvironmentRefusedError(outcome.code, message ?? outcome.code, outcome.detail)
}

/**
 * The checkout's coordinates, for a declaration to be pinned to.
 *
 * `origin` if the checkout has one, else its first remote; `HEAD`'s full hash.
 * `undefined` for anything that is not a git checkout with both — the
 * resolver then reports the declaration as unversioned rather than running
 * an image no commit can be traced to.
 */
export async function readRepositoryCoordinates(
  root: string | null | undefined
): Promise<{ remote: string; commitSha: string } | undefined> {
  const path = root?.trim()
  if (!path) return undefined
  const { gitLog, gitRemotes } = await import("@/lib/git/commands")
  const [remotes, head] = await Promise.all([
    gitRemotes(path).catch(() => []),
    gitLog(path, 1, 0).catch(() => []),
  ])
  const remote = (remotes.find((entry) => entry.name === "origin") ?? remotes[0])?.fetchUrl?.trim()
  const commitSha = head[0]?.hash?.trim()
  return remote && commitSha ? { remote, commitSha } : undefined
}
