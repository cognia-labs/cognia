"use client"

/**
 * Teammate execution-binding field (ADR-0090).
 *
 * Edits `TeammateConfig.execution` — `inherit | pinned | pool` — with a live
 * delegation-mode preview: the candidate child spec implied by the current
 * binding is resolved through the SAME `resolveAgentExecutionSpec` authority
 * and classified via `decideDelegationMode` (the registry-time native filter
 * in `lib/agent/builtin-catalog/projection` is that decision's conservative
 * projection). Refs only: this field never accepts endpoints or key
 * material.
 *
 * Deployments, credentials and pool candidates are picked from this host's
 * deployment profiles, never typed: a typed id that names nothing used to be
 * found out by a failed dispatch. A saved value the store no longer knows
 * stays visible, marked unknown. The preview under the pickers runs the
 * reconciliation dispatch applies (`resolveMemberExecutionTarget`), so what it
 * says is what the next turn does.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import {
  canonicalCredentialRef,
  canonicalDeploymentRef,
  decodeCredentialReference,
  encodeCredentialReference,
} from "@cognia/provider-types/profile-refs"
import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Badge } from "@/components/ui/badge"
import { decideDelegationMode } from "@/lib/ai/agent/execution/delegation-mode"
import { getAgentExecutionFlags } from "@/lib/ai/agent/execution/feature-flags"
import { useAgentExecutionFlag } from "@/hooks/agent/use-agent-execution-flag"
import { resolveTeammateExecutionBinding } from "@/lib/squads/teammate/execution-binding-resolver"
import {
  DeploymentPoolCoolingError,
  resolveMemberExecutionTarget,
  type MemberExecutionTargetResult,
} from "@/lib/squads/teammate/member-execution-target"
import type {
  TeammateModelCatalog,
  TeammateModelSelection,
} from "@/lib/squads/teammate/teammate-model-selection"
import { listDeploymentProfiles } from "@/lib/db/provider-profiles"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { resolveAgentExecutionSpec } from "@/lib/ai/agent/execution/resolve-agent-execution-spec"
import type { TeammateExecutionBinding } from "@cognia/plugin-contract/types/agent/agent-team"
import { useFleetSnapshot } from "@/hooks/fleet/use-fleet-snapshot"
import { resolveAgentExecutionEnvironment } from "@/lib/ai/agent/execution/host-environment"

export interface TeammateExecutionBindingFieldProps {
  value: TeammateExecutionBinding | undefined
  onChange: (next: TeammateExecutionBinding | undefined) => void
  /** Team-level default binding (preview baseline context). */
  teamDefault?: TeammateExecutionBinding
  /**
   * Whose binding this is. `team` edits the Squad default, which a pair stated
   * at the same level must agree with; `member` (default) edits one member's.
   */
  scope?: "member" | "team"
  /** The pair the binding is reconciled with, as the member's turn resolves it. */
  selection?: TeammateModelSelection
  /** The configured catalog, so routing aliases resolve as they do at dispatch. */
  catalog?: TeammateModelCatalog
}

const MODEL_ROLE_INHERIT = "__inherit__"
const RUNTIME_AUTO = "__auto__"
const REF_NONE = "__none__"
const EMPTY_CATALOG: TeammateModelCatalog = { providersServing: () => [] }

/** A credential wire string as words: whose key, vault entry, secret or variable. */
function credentialLabel(
  ref: string,
  t: ReturnType<typeof useTranslations<"agentTeamsWorkspace.teammateConfig.executionBinding">>
): string {
  const decoded = decodeCredentialReference(ref)
  if (!decoded) return t("unknownRef", { ref })
  switch (decoded.kind) {
    case "legacy-provider-settings":
      return t("credentialProviderKey", { name: decoded.providerId })
    case "subscription-vault":
      return t("credentialVault", { name: decoded.providerId })
    case "secret-store":
      return t("credentialSecret", { name: decoded.secretId })
    case "env":
      return t("credentialEnv", { name: decoded.var })
  }
}

/** The binding reconciled with the pair; `cooling` when every pool candidate rests. */
function previewTarget(input: {
  value: TeammateExecutionBinding | undefined
  teamDefault: TeammateExecutionBinding | undefined
  scope: "member" | "team"
  selection: TeammateModelSelection
  catalog: TeammateModelCatalog
  deployments: readonly DeploymentProfile[]
}): MemberExecutionTargetResult | "cooling" | undefined {
  const binding =
    input.scope === "team"
      ? resolveTeammateExecutionBinding({ teamDefault: input.value })
      : resolveTeammateExecutionBinding({ member: input.value, teamDefault: input.teamDefault })
  const { policy, candidateIds } = binding
  if (
    !policy.deploymentRef &&
    !candidateIds &&
    !policy.modelBindingRef &&
    !policy.credentialProfileRef
  )
    return undefined
  try {
    return resolveMemberExecutionTarget({
      selection: input.selection,
      binding,
      deployments: input.deployments,
      catalog: input.catalog,
    })
  } catch (error) {
    if (error instanceof DeploymentPoolCoolingError) return "cooling"
    throw error
  }
}

function previewDecision(
  value: TeammateExecutionBinding | undefined,
  teamDefault: TeammateExecutionBinding | undefined
) {
  const environment = resolveAgentExecutionEnvironment()
  const flags = getAgentExecutionFlags()
  const base = {
    surface: "team" as const,
    environment,
    flags,
    legacy: { toolsEnabled: true },
  }
  const parent = resolveAgentExecutionSpec(base).spec
  const binding = resolveTeammateExecutionBinding({ member: value, teamDefault })
  const child = resolveAgentExecutionSpec({ ...base, policy: binding.policy }).spec
  return decideDelegationMode(parent, child)
}

export function TeammateExecutionBindingField({
  value,
  onChange,
  teamDefault,
  scope = "member",
  selection,
  catalog,
}: TeammateExecutionBindingFieldProps) {
  const t = useTranslations("agentTeamsWorkspace.teammateConfig.executionBinding")
  const tIssue = useTranslations("squads.readiness.bindingIssues")
  const { snapshot } = useFleetSnapshot()
  const deployments = useClientLiveQuery(
    async () => {
      try {
        return await listDeploymentProfiles()
      } catch {
        return [] as DeploymentProfile[]
      }
    },
    [],
    [] as DeploymentProfile[]
  )
  const remoteDispatchEnabled = useAgentExecutionFlag("agentTeamRemoteDispatch")

  const mode = value?.mode ?? "inherit"
  const pinned = value?.mode === "pinned" ? value : undefined
  const pool = value?.mode === "pool" ? value : undefined
  const executionTarget = resolveTeammateExecutionBinding({
    member: value,
    teamDefault,
  }).executionTarget
  const executionTargetPatch = value?.executionTarget ? { executionTarget } : {}
  const pinnedHostRef = executionTarget.mode === "pinned" ? executionTarget.hostRef : undefined
  const hosts = snapshot.hosts ?? []
  const workerProfileReady = hosts.some((host) => host.online && host.placementReady === true)
  const remoteReady = remoteDispatchEnabled && workerProfileReady

  const decision = useMemo(() => previewDecision(value, teamDefault), [teamDefault, value])
  const knownDeployments = deployments ?? []
  const deploymentById = new Map(knownDeployments.map((entry) => [entry.id, entry]))
  const pinnedDeploymentRef = pinned?.deploymentRef
    ? canonicalDeploymentRef(pinned.deploymentRef)
    : undefined
  const pinnedDeployment = pinnedDeploymentRef ? deploymentById.get(pinnedDeploymentRef) : undefined
  // A pinned deployment signs in with its own credential only; without one,
  // any turned-on deployment's credential is a candidate.
  const credentialOptions = [
    ...new Set(
      (pinnedDeployment
        ? [pinnedDeployment]
        : knownDeployments.filter((entry) => entry.enabled !== false)
      ).flatMap((entry) =>
        entry.credentialProfileRef ? [encodeCredentialReference(entry.credentialProfileRef)] : []
      )
    ),
  ]
  const pinnedCredential = pinned?.credentialProfileRef
  const pinnedCredentialCanonical = pinnedCredential
    ? (canonicalCredentialRef(pinnedCredential) ?? pinnedCredential)
    : undefined
  const poolCandidates = (pool?.candidateIds ?? []).map(canonicalDeploymentRef)
  const unknownCandidates = poolCandidates.filter((id) => !deploymentById.has(id))
  const preview =
    deployments === undefined
      ? undefined
      : previewTarget({
          value,
          teamDefault,
          scope,
          selection: selection ?? { source: "app" },
          catalog: catalog ?? EMPTY_CATALOG,
          deployments: knownDeployments,
        })
  const deploymentLabel = (entry: DeploymentProfile) =>
    entry.enabled === false ? t("deploymentOff", { id: entry.id }) : entry.id

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs">{t("title")}</Label>
        <Badge
          variant={decision.mode === "native" ? "secondary" : "outline"}
          data-testid="delegation-mode-preview"
        >
          {decision.mode === "native"
            ? t("previewNative")
            : t("previewOrchestrated", { reasons: decision.reasons.join(", ") })}
        </Badge>
      </div>
      <p className="text-[10px] text-muted-foreground">{t("description")}</p>
      {!remoteReady && executionTarget.mode !== "colocate" ? (
        <p className="text-[10px] text-amber-600 dark:text-amber-500">
          {t(remoteDispatchEnabled ? "remotePrerequisitesHint" : "remoteDispatchDisabled")}
        </p>
      ) : null}
      <Select
        value={mode}
        onValueChange={(v) => {
          if (v === "inherit") onChange({ mode: "inherit", ...executionTargetPatch })
          else if (v === "pinned") onChange({ mode: "pinned", ...executionTargetPatch })
          else
            onChange({
              mode: "pool",
              candidateIds: pool?.candidateIds ?? [],
              ...executionTargetPatch,
            })
        }}
      >
        <SelectTrigger className="h-8 text-xs" data-testid="execution-binding-mode">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">{t("modeInherit")}</SelectItem>
          <SelectItem value="pinned">{t("modePinned")}</SelectItem>
          <SelectItem value="pool">{t("modePool")}</SelectItem>
        </SelectContent>
      </Select>

      <div className="space-y-1">
        <Label className="text-xs">{t("hostTarget")}</Label>
        <Select
          value={
            executionTarget.mode === "pinned"
              ? `host:${executionTarget.hostRef}`
              : executionTarget.mode
          }
          onValueChange={(next) =>
            onChange({
              ...(value ?? { mode: "inherit" }),
              executionTarget:
                next === "colocate"
                  ? { mode: "colocate" }
                  : next === "auto"
                    ? { mode: "auto" }
                    : { mode: "pinned", hostRef: next.slice("host:".length) },
            })
          }
        >
          <SelectTrigger className="h-8 text-xs" data-testid="execution-host-target">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="colocate">{t("hostLocal")}</SelectItem>
            <SelectItem value="auto" disabled={!remoteReady}>
              {t("hostAuto")}
            </SelectItem>
            {pinnedHostRef && !hosts.some((host) => host.hostRef === pinnedHostRef) ? (
              <SelectItem value={`host:${pinnedHostRef}`} disabled>
                {t("hostPinnedOffline", { host: pinnedHostRef })}
              </SelectItem>
            ) : null}
            {hosts.map((host) => (
              <SelectItem
                key={host.hostRef}
                value={`host:${host.hostRef}`}
                disabled={!remoteReady || !host.online || host.placementReady !== true}
              >
                {host.online
                  ? t("hostPinned", { host: host.hostRef })
                  : t("hostPinnedOffline", { host: host.hostRef })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {remoteDispatchEnabled &&
        executionTarget.mode === "pinned" &&
        !hosts.some((host) => host.hostRef === executionTarget.hostRef && host.online) ? (
          <p className="text-[10px] text-amber-600 dark:text-amber-500">
            {t("hostWaitingWarning")}
          </p>
        ) : null}
      </div>

      {pinned && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label className="text-xs">{t("runtimePolicy")}</Label>
            <Select
              value={pinned?.runtimePolicy ?? RUNTIME_AUTO}
              onValueChange={(v) =>
                onChange({
                  ...pinned,
                  runtimePolicy:
                    v === RUNTIME_AUTO ? undefined : (v as "claude-agent-sdk" | "ai-sdk"),
                })
              }
            >
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={RUNTIME_AUTO}>{t("runtimeAuto")}</SelectItem>
                <SelectItem value="claude-agent-sdk">{t("runtimeClaudeSdk")}</SelectItem>
                <SelectItem value="ai-sdk">{t("runtimeAiSdk")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("modelRole")}</Label>
            <Select
              value={pinned?.modelRole ?? MODEL_ROLE_INHERIT}
              onValueChange={(v) =>
                onChange({
                  ...pinned,
                  modelRole:
                    v === MODEL_ROLE_INHERIT ? undefined : (v as "primary" | "fast" | "powerful"),
                })
              }
            >
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={MODEL_ROLE_INHERIT}>{t("modelRoleInherit")}</SelectItem>
                <SelectItem value="primary">{t("modelRolePrimary")}</SelectItem>
                <SelectItem value="fast">{t("modelRoleFast")}</SelectItem>
                <SelectItem value="powerful">{t("modelRolePowerful")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("deploymentRef")}</Label>
            <Select
              value={pinnedDeploymentRef ?? REF_NONE}
              onValueChange={(v) =>
                onChange({
                  ...pinned,
                  deploymentRef: v === REF_NONE ? undefined : v,
                })
              }
            >
              <SelectTrigger className="h-8 text-xs" data-testid="execution-binding-deployment">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={REF_NONE}>{t("deploymentNone")}</SelectItem>
                {pinnedDeploymentRef && !pinnedDeployment ? (
                  <SelectItem value={pinnedDeploymentRef} disabled>
                    {t("unknownRef", { ref: pinnedDeploymentRef })}
                  </SelectItem>
                ) : null}
                {knownDeployments.map((entry) => (
                  <SelectItem
                    key={entry.id}
                    value={entry.id}
                    disabled={entry.enabled === false && entry.id !== pinnedDeploymentRef}
                  >
                    {deploymentLabel(entry)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {pinnedDeploymentRef && !pinnedDeployment && deployments !== undefined ? (
              <p className="text-[10px] text-amber-600 dark:text-amber-500">
                {t("unknownDeploymentWarning")}
              </p>
            ) : null}
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("credentialProfileRef")}</Label>
            <Select
              value={pinnedCredentialCanonical ?? REF_NONE}
              onValueChange={(v) =>
                onChange({
                  ...pinned,
                  credentialProfileRef: v === REF_NONE ? undefined : v,
                })
              }
            >
              <SelectTrigger className="h-8 text-xs" data-testid="execution-binding-credential">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={REF_NONE}>{t("credentialNone")}</SelectItem>
                {pinnedCredentialCanonical &&
                !credentialOptions.includes(pinnedCredentialCanonical) ? (
                  <SelectItem value={pinnedCredentialCanonical} disabled>
                    {t("unknownRef", { ref: pinnedCredentialCanonical })}
                  </SelectItem>
                ) : null}
                {credentialOptions.map((ref) => (
                  <SelectItem key={ref} value={ref}>
                    {credentialLabel(ref, t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[10px] text-muted-foreground">{t("credentialRefHint")}</p>
          </div>
        </div>
      )}

      {pool && (
        <div className="space-y-1">
          <Label className="text-xs">{t("candidateIds")}</Label>
          <ul className="space-y-1" data-testid="execution-binding-pool">
            {unknownCandidates.map((id) => (
              <li key={id} className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked
                  aria-label={t("unknownRef", { ref: id })}
                  onCheckedChange={() =>
                    onChange({
                      mode: "pool",
                      candidateIds: poolCandidates.filter((candidate) => candidate !== id),
                      ...executionTargetPatch,
                    })
                  }
                />
                <span className="text-amber-600 dark:text-amber-500">
                  {t("unknownRef", { ref: id })}
                </span>
              </li>
            ))}
            {knownDeployments.map((entry) => {
              const checked = poolCandidates.includes(entry.id)
              return (
                <li key={entry.id} className="flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={checked}
                    disabled={entry.enabled === false && !checked}
                    aria-label={deploymentLabel(entry)}
                    onCheckedChange={(next) =>
                      onChange({
                        mode: "pool",
                        // Order is the pick order: a new candidate goes last.
                        candidateIds:
                          next === true
                            ? [...poolCandidates, entry.id]
                            : poolCandidates.filter((candidate) => candidate !== entry.id),
                        ...executionTargetPatch,
                      })
                    }
                  />
                  <span>{deploymentLabel(entry)}</span>
                </li>
              )
            })}
          </ul>
          {deployments !== undefined && knownDeployments.length === 0 ? (
            <p className="text-[10px] text-muted-foreground">{t("noDeployments")}</p>
          ) : null}
          <p className="text-[10px] text-muted-foreground">{t("candidateIdsHint")}</p>
        </div>
      )}

      {preview === "cooling" ? (
        <p className="text-[10px] text-muted-foreground" data-testid="execution-binding-preview">
          {t("previewCooling")}
        </p>
      ) : preview && !preview.ok ? (
        <p
          className="text-[10px] text-amber-600 dark:text-amber-500"
          data-testid="execution-binding-preview"
          data-issue={preview.diagnostic.code}
        >
          {t("previewInvalid", {
            reason: tIssue(preview.diagnostic.code, {
              deploymentRef: preview.diagnostic.deploymentRef ?? "",
              providerId: preview.diagnostic.providerId ?? "",
              hasProvider: preview.diagnostic.providerId ? "yes" : "no",
              role: preview.diagnostic.role ?? "",
              model: preview.diagnostic.model ?? "",
            }),
          })}
        </p>
      ) : preview?.ok && preview.target.deploymentRef ? (
        <p className="text-[10px] text-muted-foreground" data-testid="execution-binding-preview">
          {t("previewRunsOn", {
            deployment: preview.target.deploymentRef,
            model: preview.target.model ?? "",
            hasModel: preview.target.model ? "yes" : "no",
          })}
        </p>
      ) : null}
    </div>
  )
}
