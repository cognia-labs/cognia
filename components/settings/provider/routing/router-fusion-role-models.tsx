"use client"

// The three model aliases Cascade and Panel seat their roles from (ADR-0188,
// ADR-0268 R4), read where the person decides them: which model each alias
// names on their keys, on a Claude Code thread (where an alias naming an
// OpenAI model runs on an enabled Codex configuration) and on a Codex thread,
// whether a Panel can seat two independent members, and a one-step fill for the
// aliases that are missing, with the catalog's recommended models for the
// providers they enabled. The aliases themselves are edited under Model
// aliases; this card never rewrites one that exists.

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangle } from "lucide-react"

import { useAliasesFollowHost } from "@/hooks/ai/use-aliases-follow-host"
import { useModelLabel } from "@/hooks/ai/use-model-label"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ROLE_CLASS_ALIASES } from "@cognia/router-fusion/config/builtin-catalog"
import { findEnabledMapping } from "@cognia/provider-routing/alias-resolver"
import { generateDefaultMappings } from "@cognia/provider-routing/default-mappings"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"
import type { AppSettings } from "@cognia/agent-config-types"
import { tierRankingInput } from "@cognia/provider-routing/build-preview-engine"
import {
  engineAliasRefs,
  engineOfDeployment,
  type DeploymentRef,
  type EngineLane,
} from "@/lib/router-fusion/engine/engine-lane"
import { codexPeerOf } from "@/lib/router-fusion/gate/thread-engine-lane"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

type RoleClass = keyof typeof ROLE_CLASS_ALIASES

/** Rows in the order a run seats them: the draft, the second member, the judge. */
const ROLE_CLASSES: readonly RoleClass[] = ["economy", "independent", "baseline"]

const CODEX_LANE: EngineLane = {
  kind: "codex",
  agentId: "role-models-preview",
  defaultModel: null,
  subscription: true,
}

export interface RoleModelRow {
  roleClass: RoleClass
  alias: string
  /** The alias's entries in order, empty when no enabled mapping names it. */
  refs: DeploymentRef[]
  /** What a Claude Code thread's role runs (Claude Code, or its Codex peer), or null for none. */
  claudeCode: { engine: "claude-code" | "codex"; modelId: string } | null
  /** The OpenAI model a Codex thread's role runs, or null for the configuration's own. */
  codex: string | null
}

function engineModel(
  lane: EngineLane,
  alias: string,
  refs: DeploymentRef[]
): { engine: "claude-code" | "codex"; modelId: string } | null {
  const first = engineAliasRefs(lane, alias, refs)[0]
  const engine = first ? engineOfDeployment(`${first.providerId}::${first.modelId}`) : null
  return engine ? { engine: engine.kind, modelId: engine.modelId } : null
}

/**
 * What each role alias names, from the person's mappings. `codexPeerAgentId`
 * is the Codex configuration a Claude Code thread would seat OpenAI models on.
 */
export function roleModelRows(
  mappings: readonly ModelMapping[] | undefined,
  codexPeerAgentId?: string
): RoleModelRow[] {
  const claudeLane: EngineLane = {
    kind: "claude-code",
    subscription: true,
    ...(codexPeerAgentId ? { codexPeer: { agentId: codexPeerAgentId, subscription: true } } : {}),
  }
  return ROLE_CLASSES.map((roleClass) => {
    const alias = ROLE_CLASS_ALIASES[roleClass]
    const mapping = findEnabledMapping(alias, mappings)
    const refs = (mapping?.providers ?? []).map(({ providerId, modelId }) => ({
      providerId,
      modelId,
    }))
    return {
      roleClass,
      alias,
      refs,
      claudeCode: engineModel(claudeLane, alias, refs),
      codex: engineModel(CODEX_LANE, alias, refs)?.modelId ?? null,
    }
  })
}

/**
 * Whether a Panel on the person's keys can seat two different models: its
 * members come from the economy and the independent aliases, and the router
 * looks for a distinct pair among every entry of both.
 */
export function panelSeatsDistinctMembers(rows: readonly RoleModelRow[]): boolean {
  const members = rows.filter((row) => row.roleClass !== "baseline")
  if (members.some((row) => row.refs.length === 0)) return true
  const ids = new Set(
    members.flatMap((row) => row.refs.map((ref) => `${ref.providerId}::${ref.modelId}`))
  )
  return ids.size >= 2
}

export interface RouterFusionRoleModelsProps {
  /** The settings the aliases and the enabled providers are read from (the section's live copy). */
  settings: Pick<
    AppSettings,
    "modelMappings" | "providerSettings" | "customProviders" | "defaultProvider"
  > | null
  /** Edits the stored alias list (the section's settings writer). */
  saveMappings: (edit: (current: readonly ModelMapping[]) => ModelMapping[]) => Promise<void>
}

export function RouterFusionRoleModels({ settings, saveMappings }: RouterFusionRoleModelsProps) {
  const t = useTranslations("routerFusion.settings.roleModels")
  const tSettings = useTranslations("routerFusion.settings")
  const tRouting = useTranslations("providers.routingView")
  const readOnly = useAliasesFollowHost()
  const codexPeer = useExternalAgentStore((state) => codexPeerOf(state.agents))
  const [saving, setSaving] = useState(false)

  const modelLabel = useModelLabel()
  const rows = useMemo(
    () => roleModelRows(settings?.modelMappings, codexPeer),
    [settings?.modelMappings, codexPeer]
  )
  const missing = useMemo(
    () => rows.filter((row) => row.refs.length === 0).map((row) => row.alias),
    [rows]
  )
  // What the catalog would add for the missing aliases from the enabled providers.
  const fills = useMemo(() => {
    if (!settings || missing.length === 0) return []
    return generateDefaultMappings(tierRankingInput(settings)).filter((mapping) =>
      missing.includes(mapping.alias)
    )
  }, [settings, missing])

  const fill = () => {
    setSaving(true)
    // A disabled mapping with the alias's name is the person's: replaced, not doubled.
    void saveMappings((current) => [
      ...current.filter(
        (mapping) => !fills.some((added) => added.alias === mapping.alias.toLowerCase())
      ),
      ...fills,
    ])
      .then(() => toast.success(t("filled", { count: fills.length })))
      .catch((error) => {
        console.error("[router-fusion] role alias fill failed", error)
        toast.error(tSettings("saveFailed"))
      })
      .finally(() => setSaving(false))
  }

  return (
    <section
      className="space-y-2"
      aria-labelledby="router-fusion-role-models"
      data-testid="router-fusion-role-models"
    >
      <div>
        <h4 id="router-fusion-role-models" className="text-xs font-medium">
          {t("title")}
        </h4>
        <p className="text-[11px] text-muted-foreground">{t("desc")}</p>
      </div>
      <ul className="space-y-1.5">
        {rows.map((row) => (
          <li
            key={row.roleClass}
            className="space-y-1 rounded-lg border border-transparent bg-muted/50 px-3 py-2"
            data-testid={`router-fusion-role-${row.alias}`}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium">{t(`role.${row.roleClass}`)}</span>
              <Badge variant="outline" className="h-4 px-1 font-mono text-[10px] font-normal">
                {row.alias}
              </Badge>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[11px]">
              <dt className="text-muted-foreground">{t("column.keys")}</dt>
              <dd
                className="truncate font-mono"
                data-testid={`router-fusion-role-${row.alias}-keys`}
              >
                {(row.refs[0] &&
                  modelLabel({
                    providerId: row.refs[0].providerId,
                    model: row.refs[0].modelId,
                  })) ??
                  t("notSet")}
              </dd>
              <dt className="text-muted-foreground">{t("column.claudeCode")}</dt>
              <dd
                className="truncate font-mono"
                data-testid={`router-fusion-role-${row.alias}-claude-code`}
              >
                {row.claudeCode === null
                  ? t("notSet")
                  : row.claudeCode.engine === "codex"
                    ? t("viaCodex", { model: row.claudeCode.modelId })
                    : row.claudeCode.modelId}
              </dd>
              <dt className="text-muted-foreground">{t("column.codex")}</dt>
              <dd
                className="truncate font-mono"
                data-testid={`router-fusion-role-${row.alias}-codex`}
              >
                {row.codex ?? t("codexDefault")}
              </dd>
            </dl>
          </li>
        ))}
      </ul>
      {!panelSeatsDistinctMembers(rows) ? (
        <p
          className="flex items-start gap-1.5 text-[11px] text-warning"
          data-testid="router-fusion-role-models-same-panel"
        >
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
          {t("samePanel")}
        </p>
      ) : null}
      {missing.length > 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning/10 px-3 py-2"
          data-testid="router-fusion-role-models-missing"
        >
          <p className="min-w-0 flex-1 text-[11px]">
            {t("missing", { aliases: missing.join(", ") })}{" "}
            <span className="text-muted-foreground">
              {readOnly
                ? tRouting("aliasesFollowHost")
                : fills.length > 0
                  ? t("fillDesc")
                  : t("noProviders")}
            </span>
          </p>
          {readOnly ? null : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={fills.length === 0 || saving}
              onClick={fill}
              data-testid="router-fusion-role-models-fill"
            >
              {t("fill")}
            </Button>
          )}
        </div>
      ) : null}
    </section>
  )
}
