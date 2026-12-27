/**
 * Whether a Squad can dispatch right now, and if not, exactly why.
 *
 * ADR-0169 removed the runtime selector, so there is no legacy path for a
 * Squad that is missing what the durable coordinator needs. Instead of failing
 * inside `runTeamLifecycle` with an English `Error`, the gap is computed here
 * as a list of stable blocker codes. A blocked Squad stays visible and
 * editable everywhere. Only `startSquadRun` refuses it, and it refuses with
 * the same codes, so the settings panel, the fleet inspector, a chat card and
 * the CLI all say the same thing.
 *
 * Pure evaluation over injected readers. The default readers touch Dexie and
 * the host profile, and every one of them is replaceable so the rules can be
 * pinned without a database.
 */

import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import type { ProjectEnvironmentVersion } from "@cognia/plugin-contract/types/project-environment"
import type { MemberBindingIssue } from "./teammate/member-binding-preflight"
import type { MemberBindingDiagnosticCode } from "./teammate/member-execution-target"

export type SquadReadinessBlockerCode =
  /** No `repositories[]` entry with `role: "primary"`. */
  | "missing_primary_repository"
  /** More than one primary binding. The migration never produces this. */
  | "ambiguous_primary_repository"
  /** No `environmentRef`. */
  | "missing_environment_ref"
  /** The referenced environment version no longer exists, or belongs to another environment. */
  | "environment_not_found"
  /** The host cannot honour the environment's required capabilities (sandbox, network policy). */
  | "environment_unenforceable"
  /** This host has no Registry workspace controller (no native filesystem). */
  | "workspace_controller_unavailable"
  /** This process is not the authoritative host. A companion must ask the desktop. */
  | "host_unavailable"
  /** The roster has no worker teammate. */
  | "no_teammates"
  /**
   * A member's execution binding cannot run: an unknown or disabled
   * deployment, a credential it does not hold, a model role nothing resolves,
   * or a pair that contradicts it (`./teammate/member-execution-target.ts`).
   */
  | "member_binding_invalid"
  // ── A run in a lightweight SSH workspace (ADR-0082, 2026-12-17 amendment) ──
  /** The SSH host this workspace uses is no longer saved here, or another Host dials it. */
  | "remote_profile_unavailable"
  /** The folder is restricted (or its host key is not pinned yet): nothing runs there until it is trusted. */
  | "remote_workspace_untrusted"
  /** The SSH host did not answer. */
  | "remote_host_unreachable"
  /** The host's key changed or is unknown, or it asks for a one-time code. */
  | "remote_host_unverified"
  /** `git` is not on the host's PATH. */
  | "remote_git_missing"
  /** The host's Git is older than 2.17. */
  | "remote_git_too_old"
  /** The folder is inside no repository; `git init` may make it one. */
  | "remote_not_git_repository"
  /** The folder is a repository whose branch has no commit yet. */
  | "remote_repository_no_commit"
  /** The folder is inside a repository but is not its top folder: open the top folder instead. */
  | "remote_not_repository_root"
  /** The folder is a linked worktree or a submodule. */
  | "remote_linked_checkout"
  /** The checkout has uncommitted changes to tracked files, which no member worktree would see. */
  | "remote_checkout_dirty"
  /** The run integrates into the checked-out branch, but the checkout is detached. */
  | "remote_checkout_detached"
  /** The Squad binds more than one repository; only the folder exists on the host. */
  | "remote_additional_repositories"
  /** GitHub delivery or PR feedback publishes from this desktop's checkout and session. */
  | "remote_github_delivery"
  /** Required acceptance checks run through this desktop's acceptance port, which cannot reach the host. */
  | "remote_acceptance_checks"
  /** The environment reads secrets from this desktop's keyring, or runs a bootstrap agent here. */
  | "remote_environment_secrets"
  /** A member runs an external CLI agent, which works in a folder on this desktop. */
  | "remote_external_member"
  /** A member answers with a Router + Fusion run, which has no remote workspace. */
  | "remote_member_fusion"

/** What a surface can offer to clear the blocker. */
export type SquadReadinessAction =
  | "configure_repository"
  | "configure_environment"
  | "add_teammate"
  | "open_on_host"
  /** Trust the SSH workspace folder (the terminal module's trust control). */
  | "trust_remote_folder"
  /** Make the folder a repository with a first commit, after a person confirmed it. */
  | "init_remote_repository"
  /** Edit the Squad's members. */
  | "configure_teammates"
  /** Open the provider's settings (enable it, add its key). */
  | "configure_provider"
  /** Open the model routing settings (alias entries for a model role). */
  | "configure_routing"
  /** Edit the Squad's delivery and integration settings. */
  | "configure_delivery"

export interface SquadReadinessBlocker {
  code: SquadReadinessBlockerCode
  action?: SquadReadinessAction
  /** Structured, non-sensitive detail for the localized sentence. */
  detail?: {
    environmentId?: string
    versionId?: string
    repositoryIds?: string[]
    missingCapabilities?: string[]
    /** The SSH workspace folder's trust state, for `remote_workspace_untrusted`. */
    trustState?: "restricted" | "unpinned" | "unavailable"
    /** Why the host could not be vouched for, for `remote_host_unverified`. */
    hostReason?: "host_key_changed" | "host_key_unknown" | "sign_in_required"
    /** The repository's top folder, for `remote_not_repository_root` (null when unknown). */
    topLevel?: string | null
    /** The host's Git version, for `remote_git_too_old`. */
    gitVersion?: string
    /** How many tracked files have uncommitted changes, for `remote_checkout_dirty`. */
    dirtyFiles?: number
    /** The members a blocker names. */
    teammateIds?: string[]
    /** What is wrong with a member's binding, for `member_binding_invalid`. */
    binding?: {
      issue: MemberBindingDiagnosticCode
      deploymentRef?: string
      providerId?: string
      role?: string
      model?: string
    }
  }
}

export interface SquadReadiness {
  ready: boolean
  blockers: SquadReadinessBlocker[]
  evaluatedAt: number
}

type Preflight = { ok: boolean; missing: string[] }

/** What readiness learns about an SSH workspace folder. */
export type RemoteWorkspaceInspection =
  | { kind: "profile_unavailable" }
  | { kind: "untrusted"; trustState: "restricted" | "unpinned" | "unavailable" }
  | { kind: "unreachable" }
  | {
      kind: "unverified"
      reason: "host_key_changed" | "host_key_unknown" | "sign_in_required"
    }
  | {
      kind: "inspected"
      repository: import("@/lib/terminal/ssh-workspace-git").SshWorkspaceRepositoryState
    }

export interface SquadReadinessDeps {
  getEnvironmentVersion?: (versionId: string) => Promise<ProjectEnvironmentVersion | undefined>
  preflight?: (profile: ProjectEnvironmentVersion) => Preflight | Promise<Preflight>
  /** Whether THIS process may run the coordinator. Desktop and headless say yes. */
  hostIsAuthoritative?: () => boolean | Promise<boolean>
  /** Whether the Registry workspace controller exists here. */
  workspaceControllerAvailable?: () => boolean | Promise<boolean>
  /** The SSH workspace folder's trust, reachability and repository (one trust-gated command). */
  inspectRemoteWorkspace?: (
    binding: SessionSshWorkspaceBinding
  ) => Promise<RemoteWorkspaceInspection>
  /** The members whose execution binding cannot run. */
  memberBindingIssues?: (
    input: Pick<EvaluateSquadReadinessInput, "team"> & {
      teammates: NonNullable<EvaluateSquadReadinessInput["teammates"]>
    }
  ) => Promise<MemberBindingIssue[]>
  now?: () => number
}

export interface EvaluateSquadReadinessInput {
  workflowWorkspace?: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef
  team: Pick<AgentTeam, "id" | "config">
  /** The roster. Omit to skip the teammate rules (a definition-only check). */
  teammates?: readonly (Pick<AgentTeammate, "role"> &
    Partial<Pick<AgentTeammate, "id" | "config">>)[]
  /**
   * The lightweight SSH workspace the run would work in (ADR-0082,
   * 2026-12-17 amendment). Its folder is the run's one repository, so the
   * Squad's own repository bindings and the local Registry are not required;
   * the folder's trust, host and repository are. `reentry` judges a run that
   * is resuming: the checkout's own state (uncommitted changes, a detached
   * branch) matters only when a run starts.
   */
  remoteWorkspace?: { binding: SessionSshWorkspaceBinding; reentry?: boolean }
}

async function defaultGetEnvironmentVersion(
  versionId: string
): Promise<ProjectEnvironmentVersion | undefined> {
  const { getProjectEnvironmentVersion } = await import("@/lib/db/project-environments")
  return getProjectEnvironmentVersion(versionId)
}

async function defaultPreflight(profile: ProjectEnvironmentVersion): Promise<Preflight> {
  // Lazy import keeps this module a leaf for the pure callers.
  // Actively probe local confinement and network allowlist capabilities BEFORE
  // evaluating preflight (AGT04 / AGT05): previously a fresh adapter started
  // with `confinementProven = false` and deadlocked every sandboxed or
  // network-restricted Squad before `prepare()` could ever run.
  const { createLocalTauriExecutionEnvironment, probeLocalTauriEnvironmentCapabilities } =
    await import("@/lib/ai/agent/execution/local-tauri-environment")
  const needsAllowlist =
    profile.policy.network === "allowlist" || (profile.policy.allowedDomains?.length ?? 0) > 0
  const needsProbe =
    profile.policy.requireSandbox ||
    profile.policy.network === "off" ||
    needsAllowlist ||
    profile.policy.requiredRuntimeCapabilities.some(
      (value) => value === "sandbox" || value === "network_policy"
    )
  if (!needsProbe) {
    return createLocalTauriExecutionEnvironment().preflight(profile)
  }
  const probed = await probeLocalTauriEnvironmentCapabilities()
  return createLocalTauriExecutionEnvironment({
    sandboxSupported: probed.sandboxSupported,
    networkPolicySupported: needsAllowlist
      ? probed.networkAllowlistSupported
      : probed.networkOffSupported,
  }).preflight(profile)
}

async function defaultHostIsAuthoritative(): Promise<boolean> {
  const { detectHostProfile } = await import("@/lib/platform/capabilities")
  const profile = detectHostProfile()
  return profile === "desktop" || profile === "headless"
}

async function defaultRemotePreflight(profile: ProjectEnvironmentVersion): Promise<Preflight> {
  const { createLocalTauriExecutionEnvironment } =
    await import("@/lib/ai/agent/execution/local-tauri-environment")
  // A member worktree on an SSH host has no sandbox or network policy this
  // desktop enforces; the runtime admits the profile with the same answer.
  return createLocalTauriExecutionEnvironment({
    sandboxSupported: false,
    networkPolicySupported: false,
  }).preflight(profile)
}

async function defaultInspectRemoteWorkspace(
  binding: SessionSshWorkspaceBinding
): Promise<RemoteWorkspaceInspection> {
  const { createSshWorkspaceGit, inspectSshWorkspaceRepository } =
    await import("@/lib/terminal/ssh-workspace-git")
  const channel = createSshWorkspaceGit(binding)
  try {
    const trust = await channel.trust()
    if (trust.state !== "trusted") return { kind: "untrusted", trustState: trust.state }
    return { kind: "inspected", repository: await inspectSshWorkspaceRepository(channel) }
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code: unknown }).code)
        : ""
    if (code === "remote_workspace_profile_unavailable") return { kind: "profile_unavailable" }
    if (code === "lightweight_ssh_workspace_untrusted")
      return { kind: "untrusted", trustState: "restricted" }
    if (code === "ssh_workspace_host_unverified") {
      return {
        kind: "unverified",
        reason: (error as { reason: "host_key_changed" | "host_key_unknown" | "sign_in_required" })
          .reason,
      }
    }
    return { kind: "unreachable" }
  }
}

/** What an SSH workspace folder adds to the blockers; empty when it is ready. */
function remoteRepositoryBlockers(
  inspection: RemoteWorkspaceInspection,
  options: { reentry: boolean; integratesIntoBase: boolean }
): SquadReadinessBlocker[] {
  switch (inspection.kind) {
    case "profile_unavailable":
      return [{ code: "remote_profile_unavailable" }]
    case "untrusted":
      return [
        {
          code: "remote_workspace_untrusted",
          action: "trust_remote_folder",
          detail: { trustState: inspection.trustState },
        },
      ]
    case "unreachable":
      return [{ code: "remote_host_unreachable" }]
    case "unverified":
      return [{ code: "remote_host_unverified", detail: { hostReason: inspection.reason } }]
  }
  const repository = inspection.repository
  switch (repository.kind) {
    case "git_missing":
      return [{ code: "remote_git_missing" }]
    case "git_too_old":
      return [{ code: "remote_git_too_old", detail: { gitVersion: repository.version } }]
    case "not_repository":
      return [{ code: "remote_not_git_repository", action: "init_remote_repository" }]
    case "not_repository_root":
      return [{ code: "remote_not_repository_root", detail: { topLevel: repository.topLevel } }]
    case "linked_checkout":
      return [{ code: "remote_linked_checkout" }]
  }
  if (repository.head === null) {
    return [{ code: "remote_repository_no_commit", action: "init_remote_repository" }]
  }
  if (options.reentry) return []
  const blockers: SquadReadinessBlocker[] = []
  if (repository.dirtyFiles > 0) {
    blockers.push({ code: "remote_checkout_dirty", detail: { dirtyFiles: repository.dirtyFiles } })
  }
  if (options.integratesIntoBase && repository.branch === null) {
    blockers.push({ code: "remote_checkout_detached", action: "configure_delivery" })
  }
  return blockers
}

async function defaultMemberBindingIssues(
  input: Parameters<NonNullable<SquadReadinessDeps["memberBindingIssues"]>>[0]
): Promise<MemberBindingIssue[]> {
  const { loadMemberBindingIssues } = await import("./teammate/member-binding-preflight")
  return loadMemberBindingIssues(input)
}

const BINDING_FIX_ACTION: Record<MemberBindingIssue["diagnostic"]["fix"], SquadReadinessAction> = {
  member: "configure_teammates",
  provider: "configure_provider",
  routing: "configure_routing",
}

/** One blocker per member, with the action its fix lives behind. */
function memberBindingBlockers(issues: readonly MemberBindingIssue[]): SquadReadinessBlocker[] {
  return issues.map(({ teammateId, diagnostic }) => ({
    code: "member_binding_invalid",
    action: BINDING_FIX_ACTION[diagnostic.fix],
    detail: {
      ...(teammateId ? { teammateIds: [teammateId] } : {}),
      binding: {
        issue: diagnostic.code,
        ...(diagnostic.deploymentRef ? { deploymentRef: diagnostic.deploymentRef } : {}),
        ...(diagnostic.providerId ? { providerId: diagnostic.providerId } : {}),
        ...(diagnostic.role ? { role: diagnostic.role } : {}),
        ...(diagnostic.model ? { model: diagnostic.model } : {}),
      },
    },
  }))
}

function defaultWorkspaceControllerAvailable(): Promise<boolean> {
  // The Registry controller opens dispatch leases through the native task
  // workspace crate, which only the desktop and headless hosts carry.
  return defaultHostIsAuthoritative()
}

/**
 * Evaluate readiness. Blockers are ordered from the cheapest to fix to the
 * most structural, so the first one is the one to show when only one fits.
 */
export async function evaluateSquadReadiness(
  input: EvaluateSquadReadinessInput,
  deps: SquadReadinessDeps = {}
): Promise<SquadReadiness> {
  const now = deps.now ?? Date.now
  const blockers: SquadReadinessBlocker[] = []
  const config = input.team.config

  const remote = input.remoteWorkspace

  if (input.teammates && !input.teammates.some((member) => member.role === "teammate")) {
    blockers.push({ code: "no_teammates", action: "add_teammate" })
  }
  if (input.teammates) {
    // A store this host cannot read leaves the judgement to dispatch, which
    // refuses the same binding with the same diagnostic.
    const issues = await (deps.memberBindingIssues ?? defaultMemberBindingIssues)({
      team: input.team,
      teammates: input.teammates,
    }).catch(() => [])
    blockers.push(...memberBindingBlockers(issues))
  }

  const primaries = (config.repositories ?? []).filter(
    (repository) => repository.role === "primary"
  )
  const graph = input.workflowWorkspace
  if (graph) {
    const { requireWorkflowSquad } = await import("@/lib/task-workspace/remote-workflow")
    if (
      graph.squadId !== input.team.id ||
      remote ||
      config.repositories?.length ||
      config.environmentRef
    )
      throw new Error("Incompatible workflow workspace")
    await requireWorkflowSquad(graph).check()
  }
  if (remote || graph) {
    // The folder on the host is the run's one repository.
    if ((config.repositories?.length ?? 0) > 1) {
      blockers.push({
        code: "remote_additional_repositories",
        action: "configure_repository",
        detail: { repositoryIds: (config.repositories ?? []).map((repository) => repository.id) },
      })
    }
    if (config.githubDeliveryPolicy) {
      blockers.push({ code: "remote_github_delivery", action: "configure_delivery" })
    }
    if ((config.workspaceIsolation?.integration?.requiredChecks?.length ?? 0) > 0) {
      blockers.push({ code: "remote_acceptance_checks", action: "configure_delivery" })
    }
    const members = (input.teammates ?? []).filter((member) => member.role === "teammate")
    const external = members.filter(
      (member) => (member.config?.runtime ?? "claude") !== "claude" || member.config?.cogniaModel
    )
    if (external.length > 0) {
      blockers.push({
        code: "remote_external_member",
        action: "configure_teammates",
        detail: { teammateIds: external.flatMap((member) => (member.id ? [member.id] : [])) },
      })
    }
    const fusion = members.filter(
      (member) => member.config?.fusionAction && member.config.fusionAction !== "auto"
    )
    if (fusion.length > 0) {
      blockers.push({
        code: "remote_member_fusion",
        action: "configure_teammates",
        detail: { teammateIds: fusion.flatMap((member) => (member.id ? [member.id] : [])) },
      })
    }
  } else if (primaries.length === 0) {
    blockers.push({ code: "missing_primary_repository", action: "configure_repository" })
  } else if (primaries.length > 1) {
    blockers.push({
      code: "ambiguous_primary_repository",
      action: "configure_repository",
      detail: { repositoryIds: primaries.map((repository) => repository.id) },
    })
  }

  const ref = config.environmentRef
  if (!ref) {
    if (!graph) blockers.push({ code: "missing_environment_ref", action: "configure_environment" })
  } else {
    const version = await (deps.getEnvironmentVersion ?? defaultGetEnvironmentVersion)(
      ref.versionId
    ).catch(() => undefined)
    if (!version || version.environmentId !== ref.environmentId) {
      blockers.push({
        code: "environment_not_found",
        action: "configure_environment",
        detail: { environmentId: ref.environmentId, versionId: ref.versionId },
      })
    } else {
      if (
        remote &&
        ((version.keyringReferences?.length ?? 0) > 0 || version.bootstrapAgent?.enabled === true)
      ) {
        blockers.push({
          code: "remote_environment_secrets",
          action: "configure_environment",
          detail: { environmentId: ref.environmentId, versionId: ref.versionId },
        })
      }
      const check = await (deps.preflight ?? (remote ? defaultRemotePreflight : defaultPreflight))(
        version
      )
      if (!check.ok) {
        blockers.push({
          code: "environment_unenforceable",
          action: "configure_environment",
          detail: {
            environmentId: ref.environmentId,
            versionId: ref.versionId,
            missingCapabilities: [...check.missing],
          },
        })
      }
    }
  }

  const authoritative = await (deps.hostIsAuthoritative ?? defaultHostIsAuthoritative)()
  if (!authoritative) {
    blockers.push({ code: "host_unavailable", action: "open_on_host" })
  } else if (remote) {
    // Trust first: a restricted folder is not inspected at all, because even
    // a read-only Git command goes through the trust-gated agent channel.
    const inspection = await (deps.inspectRemoteWorkspace ?? defaultInspectRemoteWorkspace)(
      remote.binding
    )
    blockers.push(
      ...remoteRepositoryBlockers(inspection, {
        reentry: remote.reentry === true,
        integratesIntoBase:
          (config.workspaceIsolation?.reconcile ?? "manual") === "merge-all" &&
          config.workspaceIsolation?.integration?.target === "base",
      })
    )
  } else if (
    !graph &&
    !(await (deps.workspaceControllerAvailable ?? defaultWorkspaceControllerAvailable)())
  ) {
    blockers.push({ code: "workspace_controller_unavailable", action: "open_on_host" })
  }

  return { ready: blockers.length === 0, blockers, evaluatedAt: now() }
}

/** Every blocker code, in display order. Pinned by the i18n coverage test. */
export const SQUAD_READINESS_BLOCKER_CODES: readonly SquadReadinessBlockerCode[] = [
  "no_teammates",
  "member_binding_invalid",
  "missing_primary_repository",
  "ambiguous_primary_repository",
  "missing_environment_ref",
  "environment_not_found",
  "environment_unenforceable",
  "host_unavailable",
  "workspace_controller_unavailable",
  "remote_profile_unavailable",
  "remote_workspace_untrusted",
  "remote_host_unreachable",
  "remote_host_unverified",
  "remote_git_missing",
  "remote_git_too_old",
  "remote_not_git_repository",
  "remote_repository_no_commit",
  "remote_not_repository_root",
  "remote_linked_checkout",
  "remote_checkout_dirty",
  "remote_checkout_detached",
  "remote_additional_repositories",
  "remote_github_delivery",
  "remote_acceptance_checks",
  "remote_environment_secrets",
  "remote_external_member",
  "remote_member_fusion",
]
