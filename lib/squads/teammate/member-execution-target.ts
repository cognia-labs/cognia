/**
 * Where a Squad member's turn runs: its provider/model pair
 * (`./teammate-model-selection.ts`) reconciled with its execution binding
 * (`./execution-binding-resolver.ts`) into one target. Every rail, the frozen
 * execution spec, remote placement, the handoff envelope and the worker read
 * this one answer, so a pinned deployment, its credential and its model role
 * mean the same thing on this device and on a worker.
 *
 * - **Deployment.** A pinned binding names one; a pool binding names
 *   candidates, and the first that exists, is enabled and is not cooling down
 *   after a rate limit is picked. A member that names only a provider gets an
 *   implicit pin on that provider's deployment, which is not validated against
 *   the profile store (the provider id is the deployment id).
 * - **Credential.** Canonicalised to its wire string (`credential:<id>`, …).
 *   A pinned deployment runs on its own credential, so naming another one is
 *   a conflict, not a silent swap.
 * - **Model role.** `primary` / `fast` / `powerful` resolve to the pinned
 *   deployment's `modelRoles`, else to the same-named routing alias's entry for
 *   that deployment's provider; with no deployment pinned, an enabled alias of
 *   that name routes on its own. Anything else is a diagnostic, before
 *   dispatch.
 * - **Pair against binding.** Where the two disagree, the more specific level
 *   wins (member over agent over Squad default; a managed binding over all).
 *   The same level saying two things (a member's provider and its own pinned
 *   deployment) is a conflict the person resolves.
 */

import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import {
  canonicalCredentialRef,
  canonicalDeploymentRef,
  encodeCredentialReference,
} from "@cognia/provider-types/profile-refs"
import type { ExecutionBindingSource, ResolvedTeammateBinding } from "./execution-binding-resolver"
import type {
  TeammateModelCatalog,
  TeammateModelSelection,
  TeammateModelSource,
} from "./teammate-model-selection"

export type TeammateModelRole = "primary" | "fast" | "powerful"

const MODEL_ROLES: ReadonlySet<string> = new Set(["primary", "fast", "powerful"])

export type MemberBindingDiagnosticCode =
  /** A pinned deployment id the profile store does not know. */
  | "deployment_unknown"
  /** A pinned deployment whose provider is turned off. */
  | "deployment_disabled"
  /** A credential reference that names no known slot. */
  | "credential_invalid"
  /** A credential other than the pinned deployment's own. */
  | "credential_mismatch"
  /** A model role neither the deployment nor a routing alias defines. */
  | "role_unresolved"
  /** The member's provider and its own pinned deployment disagree. */
  | "provider_conflict"
  /** The member's model and its own binding (role or deployment) disagree. */
  | "model_conflict"
  /** A pool binding with no candidates. */
  | "pool_empty"
  /** A pool whose candidates are all unknown or disabled. */
  | "pool_unavailable"

export interface MemberBindingDiagnostic {
  code: MemberBindingDiagnosticCode
  /** Where the fix lives: the member's own settings, a provider, or the routing aliases. */
  fix: "member" | "provider" | "routing"
  deploymentRef?: string
  providerId?: string
  role?: TeammateModelRole
  model?: string
  credentialRef?: string
}

const DIAGNOSTIC_TEXT: Record<MemberBindingDiagnosticCode, string> = {
  deployment_unknown: "its pinned deployment does not exist",
  deployment_disabled: "its pinned deployment's provider is turned off",
  credential_invalid: "its credential reference names no credential slot",
  credential_mismatch: "its credential is not the pinned deployment's own",
  role_unresolved: "its model role is defined neither by the deployment nor by a routing alias",
  provider_conflict: "its provider and its pinned deployment disagree",
  model_conflict: "its model and its execution binding disagree",
  pool_empty: "its deployment pool has no candidates",
  pool_unavailable: "no deployment in its pool exists and is enabled",
}

/** A member whose binding cannot run as configured. Raised before anything is dispatched. */
export class TeammateBindingError extends Error {
  constructor(
    readonly teammateName: string,
    readonly diagnostic: MemberBindingDiagnostic
  ) {
    const subject = [diagnostic.deploymentRef, diagnostic.role, diagnostic.model]
      .filter(Boolean)
      .join(", ")
    super(
      `Teammate "${teammateName}" cannot run: ${DIAGNOSTIC_TEXT[diagnostic.code]}` +
        (subject ? ` (${subject})` : "") +
        ". Fix it in the member's execution binding or the provider settings, then retry."
    )
    this.name = "TeammateBindingError"
  }
}

/**
 * Every candidate in a member's pool is cooling down after rate limits. Worded
 * as a rate limit with its retry delay so the run's rate-limit resume
 * (`parseRateLimitCooldown`) schedules the retry.
 */
export class DeploymentPoolCoolingError extends Error {
  constructor(
    readonly retryAt: number,
    now: number
  ) {
    const seconds = Math.max(1, Math.ceil((retryAt - now) / 1000))
    super(
      `Rate limit: every deployment in this member's pool is cooling down; retry after ${seconds}s`
    )
    this.name = "DeploymentPoolCoolingError"
  }
}

// ---- Cooldown ---------------------------------------------------------------

/** How long a rate-limited deployment sits out when the provider gave no delay. */
export const DEFAULT_DEPLOYMENT_COOLDOWN_MS = 60_000
/** The longest a provider's Retry-After can bench a deployment. */
export const MAX_DEPLOYMENT_COOLDOWN_MS = 600_000

const cooldowns = new Map<string, number>()

/** Bench a deployment after a rate limit, for its Retry-After or the default. */
export function coolDownDeployment(
  deploymentRef: string,
  retryAfterMs: number | undefined,
  now: number = Date.now()
): number {
  const delay =
    typeof retryAfterMs === "number" && retryAfterMs > 0
      ? Math.min(retryAfterMs, MAX_DEPLOYMENT_COOLDOWN_MS)
      : DEFAULT_DEPLOYMENT_COOLDOWN_MS
  const ref = canonicalDeploymentRef(deploymentRef)
  const until = Math.max(cooldowns.get(ref) ?? 0, now + delay)
  cooldowns.set(ref, until)
  return until
}

/** When a deployment's cooldown ends, or `undefined` when it is not cooling. */
export function deploymentCooldownUntil(
  deploymentRef: string,
  now: number = Date.now()
): number | undefined {
  const ref = canonicalDeploymentRef(deploymentRef)
  const until = cooldowns.get(ref)
  if (until === undefined) return undefined
  if (until <= now) {
    cooldowns.delete(ref)
    return undefined
  }
  return until
}

export function __resetDeploymentCooldownsForTests(): void {
  cooldowns.clear()
}

// ---- Resolution -------------------------------------------------------------

export interface MemberExecutionTarget {
  /** Absent: the provider is chosen downstream (app default or the router). */
  provider?: string
  /** Absent: the provider's own default model applies. */
  model?: string
  /** The model is a routing alias, so the router decides the provider. */
  alias?: boolean
  /** Canonical deployment id, when one is pinned or picked from a pool. */
  deploymentRef?: string
  /** Canonical credential wire string. */
  credentialProfileRef?: string
  /** The binding's model role, already resolved into {@link model}. */
  modelRole?: TeammateModelRole
  /** The pool the deployment was picked from. */
  pool?: readonly string[]
  /** Which side decided the pair. */
  decidedBy: "selection" | "binding"
}

export type MemberExecutionTargetResult =
  { ok: true; target: MemberExecutionTarget } | { ok: false; diagnostic: MemberBindingDiagnostic }

export interface ResolveMemberExecutionTargetInput {
  selection: TeammateModelSelection
  binding: Pick<ResolvedTeammateBinding, "policy" | "candidateIds" | "source">
  /** The binding was derived from the member's provider rather than authored. */
  implicitBinding?: boolean
  deployments: readonly DeploymentProfile[]
  catalog: TeammateModelCatalog
  now?: number
  /** Pool candidates already tried in this turn. */
  exclude?: ReadonlySet<string>
  /** Whether this model may be asked now, beyond the Squad's own cooldowns (the app's circuit breaker). */
  modelAvailable?: (providerId: string, modelId: string) => boolean
  /** Restrict a pool pick to providers the caller can switch to (in-turn rotation). */
  acceptsProvider?: (providerId: string) => boolean
}

const BINDING_RANK: Record<ExecutionBindingSource, number> = {
  managed: 5,
  member: 4,
  run: 3,
  "team-default": 2,
  "app-default": 1,
}

const SELECTION_RANK: Record<TeammateModelSource, number> = {
  budget: 0,
  member: 4,
  agent: 3,
  team: 2,
  app: 1,
}

/** Whether the pair and the binding were stated at the same level. */
function sameLevel(binding: ExecutionBindingSource, selection: TeammateModelSource): boolean {
  return (
    (binding === "member" && selection === "member") ||
    (binding === "team-default" && selection === "team")
  )
}

function providerOf(deployment: DeploymentProfile): string {
  return deployment.legacyProviderId ?? deployment.id
}

type PoolPick =
  | { kind: "picked"; ref: string; deployment: DeploymentProfile }
  | { kind: "cooling"; retryAt: number }
  | { kind: "none" }

/** What the member's pair says about one provider's deployment. */
function selectionOn(
  provider: string,
  selection: TeammateModelSelection,
  catalog: TeammateModelCatalog
) {
  const providerDiffers = Boolean(
    selection.provider && !selection.alias && selection.provider !== provider
  )
  const modelUnserved = Boolean(
    !selection.provider &&
    selection.model &&
    !selection.alias &&
    servedOnlyElsewhere(selection.model, provider, catalog)
  )
  // A routing alias fits a deployment only through its entry for it.
  const aliasModel =
    selection.alias && selection.model
      ? catalog.aliasModelFor?.(selection.model, provider)
      : undefined
  return {
    providerDiffers,
    modelUnserved,
    aliasDiffers: Boolean(selection.alias && !aliasModel),
    model: selection.alias
      ? aliasModel
      : providerDiffers || modelUnserved
        ? undefined
        : selection.model,
  }
}

/** The model a deployment runs for this member, absent when its provider's default decides. */
function modelOn(
  deployment: DeploymentProfile,
  { selection, catalog }: ResolveMemberExecutionTargetInput,
  role: TeammateModelRole | undefined
): string | undefined {
  const provider = providerOf(deployment)
  const roleModel = role && resolveRole(role, deployment, provider, catalog)?.model
  const own = selection.model
    ? selection.source === "budget"
      ? catalog.aliasModelFor?.(selection.model, provider)
      : selectionOn(provider, selection, catalog).model
    : undefined
  // A budget downshift names a cheaper model than the role does.
  const named = selection.source === "budget" ? (own ?? roleModel) : (roleModel ?? own)
  return named ?? deployment.modelRoles?.primary
}

function pickFromPool(
  pool: readonly string[],
  input: ResolveMemberExecutionTargetInput,
  role: TeammateModelRole | undefined,
  now: number
): PoolPick {
  let retryAt: number | undefined
  for (const ref of pool) {
    if (input.exclude?.has(ref)) continue
    const deployment = input.deployments.find((entry) => entry.id === ref)
    if (!deployment || deployment.enabled === false) continue
    const provider = providerOf(deployment)
    if (input.acceptsProvider && !input.acceptsProvider(provider)) continue
    const cooling = deploymentCooldownUntil(ref, now)
    const model = modelOn(deployment, input, role) ?? input.catalog.defaultModelFor?.(provider)
    const healthy = !model || (input.modelAvailable?.(provider, model) ?? true)
    if (cooling === undefined && healthy) return { kind: "picked", ref, deployment }
    const until = cooling ?? now + DEFAULT_DEPLOYMENT_COOLDOWN_MS
    retryAt = retryAt === undefined ? until : Math.min(retryAt, until)
  }
  return retryAt === undefined ? { kind: "none" } : { kind: "cooling", retryAt }
}

/** The model a role names on one provider's deployment, or via its alias. */
function resolveRole(
  role: TeammateModelRole,
  deployment: DeploymentProfile | undefined,
  provider: string | undefined,
  catalog: TeammateModelCatalog
): { model: string; alias?: boolean } | undefined {
  const fromDeployment = deployment?.modelRoles?.[role]
  if (fromDeployment) return { model: fromDeployment }
  if (provider) {
    const fromAlias = catalog.aliasModelFor?.(role, provider)
    return fromAlias ? { model: fromAlias } : undefined
  }
  // Nothing pins a provider: an enabled alias of the role's name routes itself.
  return catalog.isAlias?.(role) ? { model: role, alias: true } : undefined
}

/** A model the catalog places elsewhere: listed, but not by this provider. */
function servedOnlyElsewhere(model: string, provider: string, catalog: TeammateModelCatalog) {
  const serving = catalog.providersServing(model)
  return serving.length > 0 && !serving.includes(provider)
}

function selectionTarget(
  selection: TeammateModelSelection,
  extra: Partial<MemberExecutionTarget> = {}
): MemberExecutionTarget {
  return {
    ...(selection.provider && !selection.alias ? { provider: selection.provider } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.alias ? { alias: true } : {}),
    ...extra,
    decidedBy: "selection",
  }
}

/** Reconcile a member's pair with its binding. Throws {@link DeploymentPoolCoolingError}. */
export function resolveMemberExecutionTarget(
  input: ResolveMemberExecutionTargetInput
): MemberExecutionTargetResult {
  const { selection, binding, catalog } = input
  const now = input.now ?? Date.now()
  const fail = (diagnostic: MemberBindingDiagnostic): MemberExecutionTargetResult => ({
    ok: false,
    diagnostic,
  })

  const rawRole = binding.policy.modelBindingRef
  const role = rawRole && MODEL_ROLES.has(rawRole) ? (rawRole as TeammateModelRole) : undefined

  // ---- Deployment ----------------------------------------------------------
  let deploymentRef: string | undefined
  let deployment: DeploymentProfile | undefined
  let pool: string[] | undefined
  if (binding.candidateIds) {
    pool = [...new Set(binding.candidateIds.map(canonicalDeploymentRef).filter(Boolean))]
    if (pool.length === 0) return fail({ code: "pool_empty", fix: "member" })
    const pick = pickFromPool(pool, input, role, now)
    if (pick.kind === "cooling") throw new DeploymentPoolCoolingError(pick.retryAt, now)
    if (pick.kind === "none") return fail({ code: "pool_unavailable", fix: "member" })
    deploymentRef = pick.ref
    deployment = pick.deployment
  } else if (binding.policy.deploymentRef) {
    deploymentRef = canonicalDeploymentRef(binding.policy.deploymentRef)
    deployment = input.deployments.find((entry) => entry.id === deploymentRef)
    if (!deployment && !input.implicitBinding)
      return fail({ code: "deployment_unknown", fix: "member", deploymentRef })
    if (deployment?.enabled === false)
      return fail({
        code: "deployment_disabled",
        fix: "provider",
        deploymentRef,
        providerId: providerOf(deployment),
      })
  }
  const deploymentProvider = deployment ? providerOf(deployment) : deploymentRef

  // ---- Credential ----------------------------------------------------------
  let credentialProfileRef: string | undefined
  if (binding.policy.credentialProfileRef) {
    credentialProfileRef = canonicalCredentialRef(binding.policy.credentialProfileRef)
    if (!credentialProfileRef)
      return fail({
        code: "credential_invalid",
        fix: "member",
        credentialRef: binding.policy.credentialProfileRef,
      })
    const own = deployment?.credentialProfileRef
    if (own && encodeCredentialReference(own) !== credentialProfileRef)
      return fail({
        code: "credential_mismatch",
        fix: "member",
        credentialRef: credentialProfileRef,
        ...(deploymentRef ? { deploymentRef } : {}),
      })
  }

  // ---- Model role ----------------------------------------------------------
  const roleModel = role
    ? resolveRole(role, deployment, deploymentProvider ?? selection.provider, catalog)
    : undefined
  if (role && !roleModel)
    return fail({
      code: "role_unresolved",
      fix: "routing",
      role,
      ...(deploymentRef ? { deploymentRef } : {}),
      ...((deploymentProvider ?? selection.provider)
        ? { providerId: deploymentProvider ?? selection.provider }
        : {}),
    })

  const bindingExtras = {
    ...(credentialProfileRef ? { credentialProfileRef } : {}),
    ...(role ? { modelRole: role } : {}),
  }
  const bindingOutranks = BINDING_RANK[binding.source] > SELECTION_RANK[selection.source]

  // ---- A deployment is pinned ----------------------------------------------
  if (deploymentProvider) {
    const pinned = {
      provider: deploymentProvider,
      deploymentRef: deploymentRef!,
      ...(pool ? { pool } : {}),
      ...bindingExtras,
      decidedBy: "binding" as const,
    }
    // A binding derived from the member's own provider adds nothing the pair
    // did not say: a budget downshift replaces the pair as it always has.
    if (selection.source === "budget" && input.implicitBinding && !pool && !role)
      return { ok: true, target: selectionTarget(selection) }
    if (selection.source === "budget") {
      // A budget downshift never moves a pinned deployment: it takes the
      // cheap alias's model on it, or leaves the deployment's own choice.
      const cheap = selection.model
        ? catalog.aliasModelFor?.(selection.model, deploymentProvider)
        : undefined
      const model = cheap ?? roleModel?.model ?? deployment?.modelRoles?.primary
      return { ok: true, target: { ...pinned, ...(model ? { model } : {}) } }
    }
    const {
      providerDiffers,
      modelUnserved,
      aliasDiffers,
      model: selectionModel,
    } = selectionOn(deploymentProvider, selection, catalog)
    const roleDiffers = Boolean(
      roleModel &&
      selectionModel &&
      selection.source !== "app" &&
      selectionModel !== roleModel.model
    )
    if (providerDiffers || modelUnserved || aliasDiffers || roleDiffers) {
      if (sameLevel(binding.source, selection.source))
        return fail({
          code: providerDiffers ? "provider_conflict" : "model_conflict",
          fix: "member",
          deploymentRef: deploymentRef!,
          ...(selection.provider ? { providerId: selection.provider } : {}),
          ...(selection.model ? { model: selection.model } : {}),
          ...(role ? { role } : {}),
        })
      // The more specific level wins. A pair stated closer to the member than
      // the binding runs as stated, without the binding's deployment.
      if (!bindingOutranks) return { ok: true, target: selectionTarget(selection) }
    }
    const model = roleModel?.model ?? selectionModel ?? deployment?.modelRoles?.primary
    return { ok: true, target: { ...pinned, ...(model ? { model } : {}) } }
  }

  // ---- No deployment: the role alone, or the pair as it is -----------------
  if (roleModel && selection.source !== "budget") {
    const differs = Boolean(
      selection.model && selection.source !== "app" && selection.model !== roleModel.model
    )
    if (differs && sameLevel(binding.source, selection.source))
      return fail({
        code: "model_conflict",
        fix: "member",
        ...(selection.model ? { model: selection.model } : {}),
        ...(role ? { role } : {}),
      })
    if (!differs || bindingOutranks) {
      return {
        ok: true,
        target: {
          ...(!roleModel.alias && selection.provider && !selection.alias
            ? { provider: selection.provider }
            : {}),
          model: roleModel.model,
          ...(roleModel.alias ? { alias: true } : {}),
          ...bindingExtras,
          decidedBy: "binding",
        },
      }
    }
  }
  return {
    ok: true,
    target: selectionTarget(selection, credentialProfileRef ? { credentialProfileRef } : {}),
  }
}
