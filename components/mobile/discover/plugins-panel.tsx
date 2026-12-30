"use client"

import { localizePluginText } from "@/hooks/plugins/use-localized-plugin-text"
import { usePluginEnableGates } from "@/hooks/plugins/use-plugin-enable-gate"
import { usePluginErrorMessage } from "@/hooks/plugins/use-plugin-error-message"
import { isPluginSwitchOn } from "@/lib/plugin/core/lifecycle-state"
import type { PluginRow } from "@/lib/db/plugin-types"
import { CogsetSwitcher } from "@/components/plugins/cogsets/cogset-switcher"
import { useCallback } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Switch } from "@/components/ui/switch"
import { setPluginEnabledForHost } from "@/lib/plugin/core/set-plugin-enabled-for-host"

type PluginListRow = Pick<PluginRow, "id"> &
  Partial<Pick<PluginRow, "name" | "version" | "enabled" | "manifest">> & {
    lifecycle?: Pick<NonNullable<PluginRow["lifecycle"]>, "intent" | "actual">
  }

export function PluginsPanel({
  rows,
  loading,
  filtered,
}: {
  rows: readonly PluginListRow[]
  loading?: boolean
  filtered?: boolean
}) {
  const t = useTranslations("mobile.plugins")
  const locale = useLocale()
  const tFeedback = useTranslations("plugins.lifecycleFeedback")
  const { evaluate, runsOnHost: mirrored } = usePluginEnableGates()
  const describe = usePluginErrorMessage()
  const onToggle = useCallback(
    async (id: string, name: string, next: boolean) => {
      const result = await setPluginEnabledForHost(id, next)
      if (!result.ok) {
        toast.error(
          result.error
            ? t("toggleFailed", { message: describe(result.error) })
            : tFeedback(next ? "enableFailed" : "disableFailed", { name })
        )
      } else if (result.queued) {
        // Queued is not applied: the Host has not answered yet.
        toast.message(tFeedback(next ? "enableQueued" : "disableQueued", { name }), {
          description: tFeedback("queuedHint"),
        })
      } else if (result.waitingForService) {
        toast.warning(tFeedback("waitingForService", { name }), {
          description: tFeedback("waitingForServiceHint"),
        })
      }
    },
    [describe, t, tFeedback]
  )

  // The cogset control heads the panel, empty or not: a paired phone switches
  // the host's cogset here (ADR-0209), and the host applies it.
  const cogsets = (
    <div className="flex" data-testid="plugins-panel-cogset">
      <CogsetSwitcher />
      <span className="ml-auto self-center text-xs text-muted-foreground">
        {tFeedback(mirrored ? "controlHost" : "controlLocal")}
      </span>
    </div>
  )

  if (rows.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        {cogsets}
        <p role="status" className="text-sm text-muted-foreground">
          {t(loading ? "loading" : filtered ? "noResults" : "empty")}
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {cogsets}
      <ItemGroup className="gap-2" data-testid="plugins-panel">
        {rows.map((row) => {
          const name = localizePluginText(row, locale).name.trim() || row.id
          const label = name === row.id ? name : `${name} (${row.id})`
          const checked = isPluginSwitchOn(row)
          const gate = evaluate(row.manifest)
          const blocked = !checked && gate.blocked
          return (
            <Item
              key={row.id}
              variant="outline"
              size="sm"
              className="bg-card"
              data-testid={`plugin-row-${row.id}`}
            >
              <ItemContent>
                <ItemTitle className="flex items-center gap-2 text-sm">
                  <span className="truncate">{name}</span>
                  {row.version ? (
                    <Badge variant="outline" className="text-[10px]">
                      v{row.version}
                    </Badge>
                  ) : null}
                </ItemTitle>
                {name !== row.id ? (
                  <span className="break-all text-xs text-muted-foreground">{row.id}</span>
                ) : null}
                {blocked ? (
                  <span className="text-xs text-muted-foreground">{gate.explanation}</span>
                ) : row.lifecycle?.actual === "waiting" && checked ? (
                  <span className="text-xs text-muted-foreground">
                    {tFeedback("waitingForServiceHint")}
                  </span>
                ) : row.lifecycle?.intent === "auto" && checked ? (
                  <span className="text-xs text-muted-foreground">{tFeedback("automatic")}</span>
                ) : null}
              </ItemContent>
              <ItemActions>
                <Switch
                  checked={checked}
                  disabled={blocked}
                  onCheckedChange={(next) => void onToggle(row.id, label, next)}
                  aria-label={t("toggleAria", { name: label })}
                  data-testid={`plugin-switch-${row.id}`}
                />
              </ItemActions>
            </Item>
          )
        })}
      </ItemGroup>
    </div>
  )
}
