/**
 * Import a cogpack (ADR-0209): plan, one review, then install.
 *
 * `planCogpackImport` does everything that can be known before anything
 * changes: verifies the file (inside `inspectCogpack`), resolves trust under
 * the plugin policy, previews every member at its pinned revision, compares
 * with what is installed, gathers the permissions, missing binaries and
 * conflicts the review shows, lists required dependencies the cogpack does not
 * carry, and — when this cogpack was imported before — diffs against that
 * import. What the review's choices add up to (installs, pins, what switching
 * turns off) is `effective-plan.ts`, which the import below follows too.
 *
 * `applyCogpackImport` installs what the user approved through the existing
 * per-source installers, writes the secrets the user typed, and as its last
 * step records the import: the cogset it creates (or updates) and the install
 * record, together or not at all. It never activates: switching is offered
 * separately. A member that could not be installed stays in the cogset and is
 * listed as missing, so the cogset is never quietly smaller than the cogpack.
 *
 * Installed plugins cannot be rolled back. An import that stops after some
 * were installed throws {@link CogpackImportIncompleteError}, which names them;
 * a new plan finds them installed, so importing again does not repeat them. An
 * update is checked against the cogset as it is now, before anything installs
 * and again in the change that records it: a plugin of the cogpack changed
 * since the review, or a deleted cogset, is a
 * {@link CogpackImportConflictError}, never overwritten.
 *
 * A cogpack that carries only agent packages creates no cogset (ADR-0271 §9):
 * switching to an empty cogset would turn every plugin off. Its install record
 * stands without one, and the plan offers no cogset update or activation.
 *
 * Agent extension packages (schema 2) are not cogset members. The plan lists
 * each one: a Pi package is an install step through Pi's own install path
 * (`runPiMutation`, the path the Agent Packages pane uses); every other host
 * manages its own packages, so its entry is `manual` and carries the
 * host-native command to run.
 */

import { loggers } from "@cognia/logging"

import { APP_VERSION } from "@/lib/app-version"
import { withConfigNotApplied } from "@/lib/db/plugin-cogsets"
import { newCogpackInstallId } from "@/lib/db/cogpack-installs"
import type { PluginRow } from "@/lib/db/plugin-types"
import type { PiMutationOutcome, PiPackagesSnapshot } from "@/lib/pi-packages/host"
import { hostNativeCommand } from "@/lib/pi-packages/hosts/commands"
import { agentPackageIdentity, marketplaceSourceFromSpec } from "@/lib/pi-packages/hosts/specs"
import { piPackageIdentity } from "@/lib/pi-packages/identity"
import {
  planPiMutation,
  type PiCliAvailability,
  type PiMutationRequest,
} from "@/lib/pi-packages/mutate"
import { piPackageSourceString } from "@/lib/pi-packages/types"
import { detectOsFamily } from "@/lib/platform/os"
import { writeConfigUnrecorded } from "@/lib/plugin/cogset/config-writes"
import { installedPluginView, type HostPlanContext } from "@/lib/plugin/cogset/host-plan"
import type { InstalledPluginView } from "@/lib/plugin/cogset/plan"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { listSecretConfigFields } from "@/lib/plugin/core/config-secrets"
import {
  installCancellation,
  PluginInstallCancelledError,
  throwIfInstallCancelled,
} from "@/lib/plugin/lifecycle/install-cancellation"
import type { UnmetProgram } from "@/lib/plugin/cli-tools/binary-status"
import type { PreInstallConflict } from "@/lib/plugin/marketplace/install-flow"
import { compareVersions } from "@/lib/plugin/package/dependency-resolver"
import type { WasmCapabilityGrantDecision } from "@/lib/plugin/security/wasm-grant"
import type { PluginManifest, PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import type {
  CogpackAgentPackage,
  CogpackInstallRow,
  CogpackMember,
  CogpackProvenance,
  CogsetMember,
  CogsetRow,
  CogsetStateRow,
  PluginInstallOrigin,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import {
  dependenciesOf,
  unmetCogpackDependencies,
  type CogpackInstalledPlugin,
  type CogpackMissingDependency,
} from "./dependencies"
import {
  importedCogsetMembers,
  leftOutCogpackMembers,
  selectedCogpackInstalls,
} from "./effective-plan"
import {
  compareInstalledRevision,
  installedOriginOf,
  type CogpackRevisionDifference,
  type InstalledRevision,
} from "./installed-revision"
import { cogpackAgentPackages, isAgentOnlyCogpack } from "./manifest"

import type { InspectedCogpack } from "./package"
import type { EmbeddedPluginInstall, EmbeddedPluginOutcome } from "./plugin-tree"
import type { CogpackUnavailableReason, MemberResolution, StagedWasmReview } from "./resolvers"
import type { CogpackTrustResult } from "./trust"
import { diffCogpackUpdate, sameJson, type CogpackUpdateEntry } from "./update-diff"

/**
 * - `same`: the pinned revision is installed.
 * - `different-source`: the pinned version is installed, but from another
 *   place, commit or platform, or with other files (or from somewhere that was
 *   never recorded). The review shows how it differs and offers the pinned one.
 * - `different-version`: another version is installed.
 */
export type CogpackMemberStatus =
  "same" | "different-source" | "different-version" | "new" | "unavailable"

export interface CogpackImportMemberPlan {
  member: CogpackMember
  status: CogpackMemberStatus
  installedVersion?: string
  /** `different-source` only: how the installed copy differs from the pinned revision. */
  revisionDifference?: CogpackRevisionDifference
  /** `different-source` only: where the installed copy came from, when that was recorded. */
  installedOrigin?: PluginInstallOrigin
  manifest?: PluginManifest
  unavailable?: MemberResolution["unavailable"]
  /** What the review pre-selects: install the cogpack's revision or not. */
  installByDefault: boolean
  permissions: PluginPermission[]
  optionalPermissions: PluginPermission[]
  networkAccess?: PluginManifest["networkAccess"]
  /** With `features`: only those need the program, the plugin works without it. */
  missingBinaries: UnmetProgram[]
  conflicts: PreInstallConflict["reasons"]
  /** Secret fields to fill in: declared by the cogpack and the plugin itself. */
  secretFields: string[]
  /** A git member: its capabilities are reviewed once fetched, before it installs. */
  reviewAfterInstall: boolean
  /** @internal The pinned install, when there is one. */
  install?: MemberResolution["install"]
}

/**
 * What the import does with an agent package.
 *
 * - `install`: a Pi package not yet declared; installed through Pi's install
 *   path when the user keeps it selected.
 * - `installed`: a Pi package already declared in that scope.
 * - `needs-workspace`: a project-scope Pi package with no workspace open.
 * - `manual`: another host's package (or Pi off the desktop); the user runs
 *   `command` with that host's CLI, or installs it in the host app when
 *   `command` is null.
 */
export type CogpackAgentPackageAction = "install" | "installed" | "needs-workspace" | "manual"

export interface CogpackAgentPackagePlan {
  /** `<host>|<scope>|<identity>`, unique in the manifest; the choice key. */
  key: string
  entry: CogpackAgentPackage
  action: CogpackAgentPackageAction
  /** The host-native command (for `install`, the `pi install` Cognia runs). */
  command: string | null
  /** `install` only: Pi is not on PATH, so the settings file is edited instead. */
  degraded: boolean
  installByDefault: boolean
}

export type { CogpackMissingDependency } from "./dependencies"

export interface CogpackImportPlan {
  inspected: InspectedCogpack
  trust: CogpackTrustResult
  compatibility: { minHostVersion: string; hostVersion: string; satisfied: boolean }
  members: CogpackImportMemberPlan[]
  /**
   * The installed plugins the members are or require, with their own
   * requirements: what {@link unmetCogpackDependencies} checks the review's
   * choices against.
   */
  installedPlugins: Record<string, CogpackInstalledPlugin>
  /** Requirements left unmet by the pre-selected choices; the review recomputes as they change. */
  missingDependencies: CogpackMissingDependency[]
  /**
   * @internal This host's side of the activation preview
   * (`previewImportedCogset`). Absent for an agent-only cogpack, which
   * creates no cogset.
   */
  activation?: HostPlanContext & { installed: InstalledPluginView[]; alwaysOn: string[] }
  /**
   * Present when this cogpack was imported before and its cogset still exists.
   * Never for an agent-only cogpack: it has no members to update a cogset with.
   */
  update?: { install: CogpackInstallRow; cogset: CogsetRow; entries: CogpackUpdateEntry[] }
  /** The agent extension packages the cogpack names (empty for schema 1). */
  agentPackages: CogpackAgentPackagePlan[]
  /** How Pi installs run: the workspace for project scope and Pi's CLI. Null off Pi. */
  piContext: { cwd: string | null; cli: PiCliAvailability } | null
}

export interface CogpackImportPlanDeps {
  inspect: (bytes: Uint8Array) => Promise<InspectedCogpack>
  resolveTrust: (
    signature: InspectedCogpack["manifest"]["signature"]
  ) => Promise<CogpackTrustResult>
  resolveMember: (
    member: CogpackMember,
    embedded: ReadonlyMap<string, Uint8Array> | undefined
  ) => Promise<MemberResolution>
  listInstalled: () => Promise<PluginRow[]>
  /**
   * What this host knows about the installed copy of a member at the member's
   * version: its recorded origin, and for an embedded member its files' digests.
   * `null` on a client that mirrors a host, which holds neither (the origins
   * are the host's, and nothing installs from here).
   */
  installedRevision: (member: CogpackMember, row: PluginRow) => Promise<InstalledRevision | null>
  getState: () => Promise<CogsetStateRow>
  isBlocked: HostPlanContext["isBlocked"]
  services: HostPlanContext["services"]
  detectConflicts: (
    pluginId: string,
    manifest: PluginManifest
  ) => Promise<PreInstallConflict | null>
  missingBinaries: (manifest: PluginManifest) => Promise<UnmetProgram[]>
  listPreviousInstalls: (cogpackId: string) => Promise<CogpackInstallRow[]>
  getCogset: (id: string) => Promise<CogsetRow | undefined>
  appVersion: string
  /** Pi's declared packages and CLI, read only when the cogpack names a Pi package. */
  loadPi: (cwd: string | null) => Promise<PiPackagesSnapshot>
  /** Shell quoting for the commands shown (`windows` → cmd). */
  osFamily: string | undefined
}

async function readInstalledRevision(
  member: CogpackMember,
  row: PluginRow
): Promise<InstalledRevision | null> {
  const [{ getInstallOrigin }, { isTauri }, { isMirroredPluginClient }] = await Promise.all([
    import("@/lib/db/plugin-install-origins"),
    import("@/lib/tauri"),
    import("@/lib/plugin/core/mirrored-client"),
  ])
  if (isMirroredPluginClient()) return null
  const record = await getInstallOrigin(row.id)
  if (member.source.kind !== "embedded" || !isTauri()) return { row, record }
  try {
    const [{ readInstalledPluginTree }, { sha256Bytes }] = await Promise.all([
      import("./plugin-tree"),
      import("@/lib/utils/hash"),
    ])
    const tree = await readInstalledPluginTree(row.id)
    const files = new Map<string, string>()
    for (const file of tree) files.set(file.path, await sha256Bytes(file.bytes))
    return { row, record, files }
  } catch (error) {
    // Without the files nothing can be compared; the review says so.
    loggers.plugin.warn(`[cogpack] could not read ${row.id}'s installed files`, {
      error: error instanceof Error ? error.message : String(error),
    })
    return { row, record }
  }
}

async function defaultPlanDeps(): Promise<CogpackImportPlanDeps> {
  const [
    { inspectCogpack },
    { resolveCogpackTrust },
    { resolveCogpackMember },
    { listPlugins },
    cogsets,
    installFlow,
    { findProgramGaps },
    { listCogpackInstallsFor },
    { hostPlanContext },
  ] = await Promise.all([
    import("./package"),
    import("./trust"),
    import("./resolvers"),
    import("@/lib/db/plugins"),
    import("@/lib/db/plugin-cogsets"),
    import("@/lib/plugin/marketplace/install-flow"),
    import("@/lib/plugin/cli-tools/binary-status"),
    import("@/lib/db/cogpack-installs"),
    import("@/lib/plugin/cogset/host-plan"),
  ])
  return {
    ...(await hostPlanContext()),
    inspect: inspectCogpack,
    resolveTrust: (signature) => resolveCogpackTrust(signature),
    resolveMember: resolveCogpackMember,
    listInstalled: listPlugins,
    installedRevision: readInstalledRevision,
    getState: cogsets.getCogsetState,
    detectConflicts: installFlow.detectConflicts,
    missingBinaries: async (manifest) => {
      const { required, features } = await findProgramGaps(manifest)
      return [...required, ...features]
    },
    listPreviousInstalls: listCogpackInstallsFor,
    getCogset: cogsets.getCogset,
    appVersion: APP_VERSION,
    loadPi: async (cwd) => (await import("@/lib/pi-packages/host")).loadPiPackages(cwd),
    osFamily: detectOsFamily(),
  }
}

function agentPackageKey(entry: CogpackAgentPackage): string {
  return `${entry.host}|${entry.scope}|${agentPackageIdentity(entry.host, entry.source)}`
}

function planAgentPackage(
  entry: CogpackAgentPackage,
  pi: PiPackagesSnapshot | null,
  workspaceRoot: string | null,
  osFamily: string | undefined
): CogpackAgentPackagePlan {
  const key = agentPackageKey(entry)
  const pkg = {
    id: entry.source.spec,
    name: entry.name,
    scope: entry.scope,
    source: {
      kind: entry.source.kind,
      spec: entry.source.spec,
      marketplace: entry.source.marketplace
        ? marketplaceSourceFromSpec(entry.source.marketplace)
        : null,
    },
  }
  const manual = (): CogpackAgentPackagePlan => ({
    key,
    entry,
    action: "manual",
    command: hostNativeCommand(entry.host, pkg, "install", osFamily),
    degraded: false,
    installByDefault: false,
  })
  if (entry.host !== "pi" || !pi) return manual()
  if (entry.scope === "project" && !workspaceRoot) {
    return { ...manual(), action: "needs-workspace" }
  }
  const declared = entry.scope === "project" ? pi.project.packages : pi.user.packages
  const base = entry.scope === "project" ? `${workspaceRoot}/.pi` : (pi.userBaseDir ?? undefined)
  const identity = piPackageIdentity(entry.source.spec, base)
  if (declared.some((item) => piPackageIdentity(piPackageSourceString(item), base) === identity)) {
    return { ...manual(), action: "installed" }
  }
  const mutation = planPiMutation(
    { kind: "install", spec: entry.source.spec, scope: entry.scope },
    pi.cli,
    osFamily
  )
  return {
    key,
    entry,
    action: "install",
    command: mutation.command ?? null,
    degraded: mutation.strategy === "settings-edit",
    installByDefault: true,
  }
}

/** How many member previews (fetches, staging, conflict and binary checks) run at once. */
const COGPACK_PREVIEW_CONCURRENCY = 4

export interface CogpackImportPlanOptions {
  /** The open workspace, where project-scope Pi packages are installed. */
  workspaceRoot?: string | null
}

/** Local files need inspection. Catalog files have already passed inspection and both pins. */
export async function planCogpackImport(
  input: Uint8Array | InspectedCogpack,
  deps?: CogpackImportPlanDeps,
  options: CogpackImportPlanOptions = {}
): Promise<CogpackImportPlan> {
  const d = deps ?? (await defaultPlanDeps())
  const workspaceRoot = options.workspaceRoot?.trim() ? options.workspaceRoot.trim() : null
  const inspected = ArrayBuffer.isView(input) ? await d.inspect(input) : input
  const { manifest } = inspected
  const trust = await d.resolveTrust(manifest.signature)
  const installedRows = await d.listInstalled()
  const installed = new Map(installedRows.map((row) => [row.id, row]))
  const memberIds = new Set(manifest.members.map((member) => member.id))

  // Each member's preview is read-only and independent of the others, so a
  // few run at once; the review keeps the cogpack's order.
  const members: CogpackImportMemberPlan[] = new Array(manifest.members.length)
  await runWithConcurrency(manifest.members, COGPACK_PREVIEW_CONCURRENCY, async (member, index) => {
    const row = installed.get(member.id)
    const resolution = await d.resolveMember(member, inspected.embedded.get(member.id))
    const manifestForReview =
      resolution.manifest ?? (row?.manifest as unknown as PluginManifest | undefined)
    let status: CogpackMemberStatus
    let difference: CogpackRevisionDifference | null = null
    let installedOrigin: PluginInstallOrigin | undefined
    if (row && row.version === member.version) {
      const revision = await d.installedRevision(member, row)
      if (revision) {
        difference = compareInstalledRevision(member, revision)
        installedOrigin = installedOriginOf(revision)
      }
      status = difference ? "different-source" : "same"
    } else if (resolution.unavailable) status = "unavailable"
    else if (row) status = "different-version"
    else status = "new"
    const installs =
      status === "new" || status === "different-version" || status === "different-source"
    const [conflict, missingBinaries] =
      installs && resolution.manifest
        ? await Promise.all([
            d.detectConflicts(member.id, resolution.manifest),
            d.missingBinaries(resolution.manifest),
          ])
        : [null, []]
    members[index] = {
      member,
      status,
      ...(row ? { installedVersion: row.version } : {}),
      ...(difference ? { revisionDifference: difference } : {}),
      ...(difference && installedOrigin ? { installedOrigin } : {}),
      ...(manifestForReview ? { manifest: manifestForReview } : {}),
      ...(resolution.unavailable ? { unavailable: resolution.unavailable } : {}),
      // The pinned version is already there: replacing it is the user's call.
      installByDefault: installs && status !== "different-source" && !!resolution.install,
      permissions: installs ? (resolution.manifest?.permissions ?? []) : [],
      optionalPermissions: installs ? (resolution.manifest?.optionalPermissions ?? []) : [],
      ...(installs && resolution.manifest?.networkAccess
        ? { networkAccess: resolution.manifest.networkAccess }
        : {}),
      missingBinaries,
      // Already installed under that id is expected for an update; only other clashes matter.
      conflicts: (conflict?.reasons ?? []).filter(
        (reason) => !reason.message.startsWith("alreadyInstalled:")
      ),
      secretFields: [
        ...new Set([...(member.secretFields ?? []), ...listSecretConfigFields(manifestForReview)]),
      ].sort(),
      reviewAfterInstall: installs && !resolution.manifest && !!resolution.install,
      ...(resolution.install ? { install: resolution.install } : {}),
    }
  })

  // The installed plugins the members are or require: requirements are
  // checked against them, the members' own and other plugins' alike.
  const installedPlugins: Record<string, CogpackInstalledPlugin> = {}
  const relevant = new Set(memberIds)
  for (const plan of members)
    for (const id of Object.keys(dependenciesOf(plan.manifest))) relevant.add(id)
  for (const id of memberIds)
    for (const dependency of Object.keys(dependenciesOf(installed.get(id)?.manifest)))
      relevant.add(dependency)
  for (const id of relevant) {
    const row = installed.get(id)
    if (row)
      installedPlugins[id] = { version: row.version, dependencies: dependenciesOf(row.manifest) }
  }
  const agentOnly = isAgentOnlyCogpack(manifest)
  let activation: CogpackImportPlan["activation"]
  let update: CogpackImportPlan["update"]
  if (!agentOnly) {
    const state = await d.getState()
    activation = {
      installed: installedRows.map(installedPluginView),
      alwaysOn: state.alwaysOn,
      isBlocked: d.isBlocked,
      services: d.services,
    }

    // The newest earlier import whose cogset still exists. An agent-only
    // import of the same id has no cogset and is passed over.
    for (const previous of await d.listPreviousInstalls(manifest.id)) {
      if (!previous.cogsetId) continue
      const cogset = await d.getCogset(previous.cogsetId)
      if (!cogset) continue
      update = {
        install: previous,
        cogset,
        entries: diffCogpackUpdate(previous.manifest, manifest, cogset),
      }
      break
    }
  }

  const missingDependencies = unmetCogpackDependencies(
    members,
    installedPlugins,
    selectedCogpackInstalls(
      { inspected, members, ...(update ? { update } : {}) },
      { mode: update ? "update" : "new", useNext: new Set() },
      new Map()
    )
  )

  const agentEntries = cogpackAgentPackages(manifest)
  let pi: PiPackagesSnapshot | null = null
  if (agentEntries.some((entry) => entry.host === "pi")) {
    try {
      pi = await d.loadPi(workspaceRoot)
    } catch {
      // Pi cannot be read here (not the desktop, or its settings are
      // unreadable): its packages become manual steps rather than failing the
      // whole import.
      pi = null
    }
  }
  const agentPackages = agentEntries.map((entry) =>
    planAgentPackage(entry, pi, workspaceRoot, d.osFamily)
  )

  return {
    inspected,
    trust,
    compatibility: {
      minHostVersion: manifest.compatibility.minHostVersion,
      hostVersion: d.appVersion,
      satisfied: compareVersions(d.appVersion, manifest.compatibility.minHostVersion) >= 0,
    },
    members,
    installedPlugins,
    missingDependencies,
    ...(activation ? { activation } : {}),
    ...(update ? { update } : {}),
    agentPackages,
    piContext: pi ? { cwd: workspaceRoot, cli: pi.cli } : null,
  }
}

export interface CogpackImportChoices {
  /** Plugin ids to install at the cogpack's revision. */
  install: ReadonlySet<string>
  /** Plugin id → secret field → value the user typed. Never stored in the cogset. */
  secrets: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Add the signer to the trusted publishers. */
  trustSigner: boolean
  /** Create a new cogset, or update the one the earlier import created. */
  mode: "new" | "update"
  /** Update mode: locally edited plugins for which the new version wins. */
  useNext: ReadonlySet<string>
  /**
   * Keys of the `install` agent packages to install through Pi. Omitted means
   * none: an agent package is only installed when the review selected it.
   */
  installAgentPackages?: ReadonlySet<string>
}

/** Why a member of an imported cogpack is not installed. */
export type CogpackMissingReason =
  | CogpackUnavailableReason
  | "install-failed"
  | "skipped"
  | "unavailable"
  /** The user cancelled the import before this member was installed. */
  | "cancelled"

/** What happened to one agent package. */
export type CogpackAgentPackageOutcome =
  | "installed"
  | "failed"
  /** An `install` entry the user deselected, or had not been reached when they cancelled. */
  | "skipped"
  | "already-installed"
  | "needs-workspace"
  /** Left to the user: `command` in the plan says how. */
  | "manual"

export interface CogpackImportResult {
  installId: string
  /**
   * The user cancelled with some of it installed: the rest is `missing`
   * (`"cancelled"`), and the signer was not trusted. A cancel before anything
   * was installed throws instead and records nothing.
   */
  cancelled?: true
  /** The cogset created or updated; null for an agent-only cogpack, which creates none. */
  cogsetId: string | null
  installed: string[]
  failed: Array<{ pluginId: string; message: string }>
  missing: Array<{ pluginId: string; reason: CogpackMissingReason }>
  /**
   * Secrets that were entered but not saved: the member's version did not
   * end up installed (failed, skipped, unavailable), or the installed version
   * does not declare the field as a secret, so writing it would store it as
   * plain config.
   */
  unappliedSecrets: Array<{
    pluginId: string
    fields: string[]
    reason: CogpackUnappliedSecretReason
  }>
  agentPackages: Array<{
    key: string
    outcome: CogpackAgentPackageOutcome
    message?: string
    /** Combined CLI output when Pi's CLI ran. */
    output?: string
  }>
}

export type CogpackUnappliedSecretReason = "not-installed" | "not-secret"

export class CogpackRefusedError extends Error {
  constructor(readonly refusedBy: NonNullable<CogpackTrustResult["refusedBy"]>) {
    super(`The plugin policy refuses this cogpack (${refusedBy})`)
    this.name = "CogpackRefusedError"
  }
}

/**
 * The cogset the review offered to update is not what it was. `changed`: the
 * user (or another import) changed plugins the cogpack carries since.
 * `deleted`: it is gone. Nothing was written to it; planning again shows the
 * difference as it is now.
 */
export class CogpackImportConflictError extends Error {
  constructor(
    readonly reason: "changed" | "deleted",
    /** The plugins whose entry in the cogset changed since the review. */
    readonly pluginIds: string[] = []
  ) {
    super(
      reason === "deleted"
        ? "The cogset this import updates was deleted"
        : "The cogset this import updates changed since it was reviewed"
    )
    this.name = "CogpackImportConflictError"
  }
}

/** The import stopped after some of it was installed, and recorded nothing. */
export class CogpackImportIncompleteError extends Error {
  constructor(
    /** The plugins it installed, which stay installed. */
    readonly installed: string[],
    /** Plan keys of the agent packages it installed. */
    readonly agentPackages: string[],
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = "CogpackImportIncompleteError"
  }
}

export interface CogpackImportApplyDeps {
  /** Install the chosen embedded members together; each reports as its files land. */
  installEmbedded: (
    plugins: readonly EmbeddedPluginInstall[],
    viaCogpack: CogpackProvenance,
    onSettled: (pluginId: string) => void,
    signal?: AbortSignal
  ) => Promise<EmbeddedPluginOutcome[]>
  /** Re-run discovery so installs that land on disk get their rows. */
  rescan: () => Promise<void>
  getPlugin: (id: string) => Promise<PluginRow | undefined>
  applyConfig: (pluginId: string, config: Record<string, unknown>) => Promise<void>
  getCogset: (id: string) => Promise<CogsetRow | undefined>
  /** Runs `work` as one database change over the cogsets and the install records. */
  transaction: <T>(work: () => Promise<T>) => Promise<T>
  /** Resolves once the user's queued changes are written into the applied cogset. */
  settleWriteThrough: () => Promise<void>
  createCogset: (draft: {
    name: string
    description?: string
    members: CogsetMember[]
    source: CogsetRow["source"]
  }) => Promise<CogsetRow>
  updateCogset: (
    id: string,
    patch: Partial<Pick<CogsetRow, "members" | "source" | "lastApplied">>
  ) => Promise<unknown>
  putInstall: (row: CogpackInstallRow) => Promise<void>
  trustSigner: (signature: NonNullable<InspectedCogpack["manifest"]["signature"]>) => Promise<void>
  defaultGrant: (manifest: PluginManifest) => WasmCapabilityGrantDecision
  newInstallId: () => string
  now: () => number
  /** Pi's install path: its CLI when reachable, else the settings edit. */
  installPiPackage: (
    request: PiMutationRequest,
    context: { cwd: string | null; cli: PiCliAvailability }
  ) => Promise<PiMutationOutcome>
}

async function defaultApplyDeps(): Promise<CogpackImportApplyDeps> {
  const [
    cogsets,
    installs,
    plugins,
    { applyPluginConfig },
    { trustCogpackSigner },
    wasmGrant,
    { getActiveCogsetWriteThrough },
  ] = await Promise.all([
    import("@/lib/db/plugin-cogsets"),
    import("@/lib/db/cogpack-installs"),
    import("@/lib/db/plugins"),
    import("@/lib/plugin/core/apply-plugin-config"),
    import("./trust"),
    import("@/lib/plugin/security/wasm-grant"),
    import("@/lib/plugin/cogset/follower-registry"),
  ])
  return {
    installEmbedded: async (...args) =>
      (await import("./plugin-tree")).installEmbeddedPlugins(...args),
    rescan: async () => {
      const { getPluginManager } = await import("@/lib/plugin/core/manager")
      await getPluginManager().scanPlugins()
    },
    getPlugin: plugins.getPlugin,
    applyConfig: (pluginId, config) => applyPluginConfig(pluginId, config),
    getCogset: cogsets.getCogset,
    transaction: cogsets.cogsetTransaction,
    settleWriteThrough: async () => {
      await getActiveCogsetWriteThrough()?.settled()
    },
    createCogset: (draft) => cogsets.createCogset(draft),
    updateCogset: (id, patch) => cogsets.updateCogset(id, patch),
    putInstall: installs.putCogpackInstall,
    trustSigner: trustCogpackSigner,
    defaultGrant: (manifest) => wasmGrant.defaultWasmGrantDecision(manifest),
    newInstallId: newCogpackInstallId,
    now: Date.now,
    installPiPackage: async (request, context) =>
      (await import("@/lib/pi-packages/host")).runPiMutation(request, context),
  }
}

export interface CogpackImportProgress {
  done: number
  total: number
  pluginId?: string
  /** Set while an agent package installs: its plan key. */
  agentPackage?: string
}

/** The member's installed copy stays: already the pinned revision, or kept by the user. */
function keepsInstalled(member: CogpackImportMemberPlan, install: ReadonlySet<string>): boolean {
  return (
    member.status === "same" ||
    ((member.status === "different-version" || member.status === "different-source") &&
      !install.has(member.member.id))
  )
}

type PlannedUpdate = NonNullable<CogpackImportPlan["update"]>

/**
 * The reviewed update against the cogset as it is now. What the user changed
 * outside the cogpack since the review (their own plugins, the name) carries
 * over; a change the update would touch is a conflict.
 */
function updateOfCurrent(
  plan: CogpackImportPlan,
  reviewed: PlannedUpdate,
  current: CogsetRow | undefined
): PlannedUpdate {
  if (!current) throw new CogpackImportConflictError("deleted")
  const entries = diffCogpackUpdate(reviewed.install.manifest, plan.inspected.manifest, current)
  const seen = new Map(reviewed.entries.map((entry) => [entry.pluginId, entry.current]))
  const changed = entries
    .filter(
      (entry) => entry.change !== "local-only" && !sameJson(entry.current, seen.get(entry.pluginId))
    )
    .map((entry) => entry.pluginId)
  // Another import may have moved the version this update starts from.
  if (changed.length > 0 || !sameJson(current.source, reviewed.cogset.source))
    throw new CogpackImportConflictError("changed", changed)
  return { ...reviewed, cogset: current, entries }
}

export interface ApplyCogpackImportOptions {
  deps?: CogpackImportApplyDeps
  onProgress?: (progress: CogpackImportProgress) => void
  /** Reviews a git member's staged capabilities; without it git members fail. */
  reviewStagedWasm?: (staged: StagedWasmReview) => Promise<WasmCapabilityGrantDecision | null>
  /**
   * Cancels what is not installed yet. Installed members stay, and the
   * import records them as it does after a partial failure. With nothing
   * installed it throws `PluginInstallCancelledError` and changes nothing.
   */
  signal?: AbortSignal
}

export async function applyCogpackImport(
  plan: CogpackImportPlan,
  choices: CogpackImportChoices,
  options: ApplyCogpackImportOptions = {}
): Promise<CogpackImportResult> {
  if (plan.trust.refusedBy) throw new CogpackRefusedError(plan.trust.refusedBy)
  const update = choices.mode === "update" ? plan.update : undefined
  if (choices.mode === "update" && !update) {
    throw new Error("This cogpack was not imported before, so there is nothing to update")
  }
  const d = options.deps ?? (await defaultApplyDeps())
  throwIfInstallCancelled(options.signal)
  if (update) updateOfCurrent(plan, update, await d.getCogset(update.cogset.id))
  const landed = { plugins: [] as string[], agentPackages: [] as string[] }
  try {
    return await importCogpack(plan, choices, update, d, options, landed)
  } catch (error) {
    if (landed.plugins.length + landed.agentPackages.length === 0) throw error
    throw new CogpackImportIncompleteError(landed.plugins, landed.agentPackages, error)
  }
}

/** The import itself. `landed` holds what is installed so far, for when it stops early. */
async function importCogpack(
  plan: CogpackImportPlan,
  choices: CogpackImportChoices,
  update: PlannedUpdate | undefined,
  d: CogpackImportApplyDeps,
  options: ApplyCogpackImportOptions,
  landed: { plugins: string[]; agentPackages: string[] }
): Promise<CogpackImportResult> {
  const { manifest, fingerprint } = plan.inspected
  const installId = d.newInstallId()
  const viaCogpack: CogpackProvenance = {
    cogpackId: manifest.id,
    version: manifest.version,
    fingerprint,
  }

  const leftOut = leftOutCogpackMembers(plan, choices)
  const toInstall = plan.members.filter(
    (member) =>
      member.install && choices.install.has(member.member.id) && !leftOut.has(member.member.id)
  )
  const install = new Set(toInstall.map((member) => member.member.id))
  const piInstalls = plan.piContext
    ? plan.agentPackages.filter(
        (item) => item.action === "install" && choices.installAgentPackages?.has(item.key)
      )
    : []
  const total = toInstall.length + piInstalls.length
  let done = 0
  options.onProgress?.({ done, total })
  const installed = landed.plugins
  const failed: CogpackImportResult["failed"] = []
  const cancelledIds = new Set<string>()
  const { signal } = options
  const embedded = toInstall.flatMap(({ install, manifest }) =>
    install && typeof install !== "function"
      ? [
          manifest?.type === "wasm"
            ? {
                ...install,
                wasmGrant: {
                  decision: d.defaultGrant(manifest),
                  offered: manifest.permissions ?? [],
                },
              }
            : install,
        ]
      : []
  )
  if (embedded.length > 0) {
    const outcomes = await d.installEmbedded(
      embedded,
      viaCogpack,
      (pluginId) => {
        done += 1
        options.onProgress?.({ done, total, pluginId })
      },
      signal
    )
    for (const outcome of outcomes) {
      if ("error" in outcome && outcome.error instanceof PluginInstallCancelledError)
        cancelledIds.add(outcome.pluginId)
      else if ("error" in outcome)
        failed.push({ pluginId: outcome.pluginId, message: outcome.error.message })
      else installed.push(outcome.pluginId)
    }
    // One that never got as far as writing its files is done as well.
    done = embedded.length
  }
  let installedByOthers = false
  for (const member of toInstall) {
    if (typeof member.install !== "function") continue
    try {
      throwIfInstallCancelled(signal)
      await member.install({
        viaCogpack,
        ...(member.manifest?.type === "wasm"
          ? { grantDecision: d.defaultGrant(member.manifest) }
          : {}),
        ...(options.reviewStagedWasm ? { reviewStagedWasm: options.reviewStagedWasm } : {}),
        ...(signal ? { signal } : {}),
      })
      installed.push(member.member.id)
      installedByOthers = true
    } catch (error) {
      if (error instanceof PluginInstallCancelledError) {
        cancelledIds.add(member.member.id)
        continue
      }
      failed.push({
        pluginId: member.member.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    done += 1
    options.onProgress?.({ done, total, pluginId: member.member.id })
  }
  // The embedded members' replacement ends in a discovery pass of its own.
  if (installedByOthers) await d.rescan()

  const agentResults: CogpackImportResult["agentPackages"] = []
  const piChosen = new Set(piInstalls.map((item) => item.key))
  let piCancelled = false
  for (const item of plan.agentPackages) {
    if (piChosen.has(item.key) && plan.piContext && signal?.aborted) piCancelled = true
    else if (piChosen.has(item.key) && plan.piContext) {
      const outcome = await d.installPiPackage(
        { kind: "install", spec: item.entry.source.spec, scope: item.entry.scope },
        plan.piContext
      )
      if (outcome.ok) landed.agentPackages.push(item.key)
      agentResults.push({
        key: item.key,
        outcome: outcome.ok ? "installed" : "failed",
        ...(outcome.error ? { message: outcome.error } : {}),
        ...(outcome.output ? { output: outcome.output } : {}),
      })
      done += 1
      options.onProgress?.({ done, total, agentPackage: item.key })
      continue
    }
    agentResults.push({
      key: item.key,
      outcome:
        item.action === "install"
          ? "skipped"
          : item.action === "installed"
            ? "already-installed"
            : item.action,
    })
  }

  const cancelled = cancelledIds.size > 0 || piCancelled
  // The last point where stopping leaves nothing behind.
  if ((cancelled || signal?.aborted) && installed.length + landed.agentPackages.length === 0)
    throw installCancellation(signal) ?? new PluginInstallCancelledError()

  // Secrets go to the plugin, never into the cogset, and only to the version
  // the import leaves in place: one installed now, one already at the
  // cogpack's version, or one the user chose to keep. A member whose install
  // failed still has its previous version on disk; that version never asked
  // for these values. Each field must be a secret in the installed manifest,
  // or the write would store it as plain config.
  const failedIds = new Set(failed.map((entry) => entry.pluginId))
  const installedIds = new Set(installed)
  const planById = new Map(plan.members.map((member) => [member.member.id, member]))
  const unappliedSecrets: CogpackImportResult["unappliedSecrets"] = []
  for (const [pluginId, values] of Object.entries(choices.secrets)) {
    const filled = Object.entries(values).filter(([, value]) => value.length > 0)
    if (filled.length === 0) continue
    const member = planById.get(pluginId)
    const inPlace =
      !!member &&
      !leftOut.has(pluginId) &&
      !failedIds.has(pluginId) &&
      (installedIds.has(pluginId) || keepsInstalled(member, install))
    const row = inPlace ? await d.getPlugin(pluginId) : undefined
    if (!row) {
      unappliedSecrets.push({
        pluginId,
        fields: filled.map(([field]) => field).sort(),
        reason: "not-installed",
      })
      continue
    }
    const declared = new Set(listSecretConfigFields(row.manifest))
    const accepted = filled.filter(([field]) => declared.has(field))
    const refused = filled.filter(([field]) => !declared.has(field)).map(([field]) => field)
    if (refused.length > 0) {
      unappliedSecrets.push({ pluginId, fields: refused.sort(), reason: "not-secret" })
    }
    if (accepted.length === 0) continue
    const config = { ...(row.config ?? {}), ...Object.fromEntries(accepted) }
    await writeConfigUnrecorded(pluginId, config, row.manifest, () =>
      d.applyConfig(pluginId, config)
    )
  }

  const missing: CogpackImportResult["missing"] = []
  for (const member of plan.members) {
    const id = member.member.id
    if (leftOut.has(id)) continue
    if (member.status === "unavailable") {
      missing.push({ pluginId: id, reason: member.unavailable?.reason ?? "unavailable" })
    } else if (failedIds.has(id)) {
      missing.push({ pluginId: id, reason: "install-failed" })
    } else if (cancelledIds.has(id)) {
      missing.push({ pluginId: id, reason: "cancelled" })
    } else if (member.status === "new" && !install.has(id)) {
      missing.push({ pluginId: id, reason: "skipped" })
    }
  }

  // Before the record, so nothing can fail once the import is recorded.
  if (choices.trustSigner && manifest.signature && !cancelled)
    await d.trustSigner(manifest.signature)

  const selection = { ...choices, install }
  const source = {
    kind: "cogpack" as const,
    cogpackId: manifest.id,
    version: manifest.version,
    fingerprint,
    installId,
  }
  // A change the user made during the installs counts as well.
  await d.settleWriteThrough()
  const cogsetId = await d.transaction(async () => {
    let id: string | null = null
    if (update) {
      const current = updateOfCurrent(plan, update, await d.getCogset(update.cogset.id))
      const members = importedCogsetMembers({ ...plan, update: current }, selection, installedIds)
      const { lastApplied } = current.cogset
      id = current.cogset.id
      await d.updateCogset(id, {
        members,
        source,
        // This cogset may be the one that runs. The plugins do not have the
        // config it now asks for until it is activated again.
        ...(lastApplied
          ? { lastApplied: withConfigNotApplied(current.cogset, lastApplied, members) }
          : {}),
      })
    } else if (!isAgentOnlyCogpack(manifest)) {
      // An agent-only cogpack gets no cogset: switching to an empty one would
      // turn every plugin off.
      const created = await d.createCogset({
        name: manifest.name,
        ...(manifest.description ? { description: manifest.description } : {}),
        members: importedCogsetMembers(plan, selection, installedIds),
        source,
      })
      id = created.id
    }
    await d.putInstall({
      id: installId,
      cogpackId: manifest.id,
      version: manifest.version,
      name: manifest.name,
      fingerprint,
      trust: plan.trust.trust,
      ...(manifest.signature
        ? {
            signerPublicKey: manifest.signature.publicKey,
            signerName: manifest.signature.publisher,
          }
        : {}),
      manifest,
      ...(id ? { cogsetId: id } : {}),
      missing,
      installedAt: d.now(),
    })
    return id
  })

  return {
    installId,
    ...(cancelled ? { cancelled } : {}),
    cogsetId,
    installed,
    failed,
    missing,
    unappliedSecrets,
    agentPackages: agentResults,
  }
}
