"use client"

// Model-alias mapping CRUD list — the heart of routing customization. Each
// row shows the alias, its fallback chain, the models in it that are skipped
// here, and edit/delete controls. A paired device shows its Host's aliases and
// cannot edit them.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { GitMerge, Pencil, Plus, Trash2 } from "lucide-react"

import { useAliasesFollowHost } from "@/hooks/ai/use-aliases-follow-host"
import { aliasNameProblem } from "@/lib/ai/routing/alias-name"
import { useSettingsStore } from "@/stores/settings"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { SettingsEmptyState } from "@/components/settings/common/settings-section"
import { FallbackChainView } from "./fallback-chain-view"
import { ModelAliasEditor } from "./model-alias-editor"
import { useSkipReason } from "./use-skip-reason"
import type {
  MappingDistributionStrategy,
  ModelMapping,
} from "@cognia/provider-types/model-mapping"

const DISTRIBUTION_LABEL = {
  priority: "distributionPriority",
  weighted: "distributionWeighted",
  "round-robin": "distributionRoundRobin",
} as const satisfies Record<MappingDistributionStrategy, string>

export function ModelAliasList() {
  const t = useTranslations("providers.routingView")
  const mappings = useSettingsStore((s) => s.settings?.modelMappings) ?? []
  const removeModelMapping = useSettingsStore((s) => s.removeModelMapping)
  const skipReason = useSkipReason()
  const readOnly = useAliasesFollowHost()

  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<ModelMapping | null>(null)

  const openNew = () => {
    setEditing(null)
    setEditorOpen(true)
  }
  const openEdit = (mapping: ModelMapping) => {
    setEditing(mapping)
    setEditorOpen(true)
  }

  /** What keeps an alias that is on, or some of its models, from being used. */
  const problemsOf = (mapping: ModelMapping, index: number): string[] => {
    if (mapping.enabled === false) return []
    // The first alias that is on with a name serves it, so only those count.
    const name = aliasNameProblem(
      mapping,
      mappings.slice(0, index).filter(({ enabled }) => enabled !== false)
    )
    if (name) return [t(name === "reserved" ? "aliasUnusedReserved" : "aliasUnusedTaken")]
    const skipped = mapping.providers.flatMap((entry) => skipReason(entry) ?? [])
    return skipped.length < mapping.providers.length ? skipped : [t("aliasNothingRuns"), ...skipped]
  }

  return (
    <div className="space-y-3">
      {readOnly && (
        <p role="note" className="rounded bg-muted/50 p-2 text-xs text-muted-foreground">
          {t("aliasesFollowHost")}
        </p>
      )}
      {mappings.length === 0 ? (
        <SettingsEmptyState
          icon={<GitMerge className="h-5 w-5" />}
          title={t("noAliases")}
          description={t(readOnly ? "noAliasesOnHost" : "noAliasesDesc")}
        />
      ) : (
        <div className="space-y-2">
          {mappings.map((m, index) => {
            const problems = problemsOf(m, index)
            return (
              <Surface
                key={m.id}
                className="flex items-start justify-between gap-3 rounded-lg border border-transparent bg-muted/50 px-3 py-2.5"
                data-testid={`alias-row-${m.alias}`}
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-sm font-medium">{m.alias}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {t(DISTRIBUTION_LABEL[m.distribution])}
                    </Badge>
                    {m.enabled === false ? (
                      <Badge variant="secondary" className="text-[10px]">
                        {t("aliasDisabled")}
                      </Badge>
                    ) : null}
                  </div>
                  <FallbackChainView entries={m.providers} />
                  {problems.length > 0 && (
                    <div className="space-y-0.5 text-xs text-warning-ink">
                      {problems.map((problem, line) => (
                        <p key={line} className="break-words">
                          {problem}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
                {!readOnly && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={t("editAlias")}
                      onClick={() => openEdit(m)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-destructive"
                      aria-label={t("deleteAlias")}
                      onClick={() => void removeModelMapping(m.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )}
              </Surface>
            )
          })}
        </div>
      )}

      {!readOnly && (
        <>
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={openNew}>
            <Plus className="mr-1 h-3 w-3" />
            {t("addAlias")}
          </Button>
          <ModelAliasEditor open={editorOpen} onOpenChange={setEditorOpen} mapping={editing} />
        </>
      )}
    </div>
  )
}
