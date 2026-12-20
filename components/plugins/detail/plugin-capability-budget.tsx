"use client"

// The Capabilities tab's agent tools: what each one costs an agent's context
// and a switch for each (ADR-0271 §7).
//
// The cost is the local token estimate of the tool's name, description and
// input schema, so it is the same number on every device. The header sums the
// tools that are on (what this plugin adds to every agent turn) against all of
// them. A tool switched off stays registered: agents stop seeing it and the
// dispatcher refuses it from their next turn, and switching it back on needs
// no reload. A tool the manifest declares but the plugin has not registered
// (it is not running, or registers the tool later) is listed with its
// declared cost and says so.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon, WrenchIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { usePluginCapabilityBudget } from "@/hooks/plugins/use-plugin-capability-budget"
import { usePluginSettingsErrorText } from "@/hooks/plugins/use-plugin-settings-error-text"
import type { PluginCapabilityTool } from "@/lib/plugin/core/plugin-capability-budget"
import { cn } from "@/lib/utils"

import { PluginDetailGroup } from "./plugin-detail-group"

export function PluginCapabilityBudget({ pluginId }: { pluginId: string }) {
  const t = useTranslations("plugins.capabilityBudget")
  const errorText = usePluginSettingsErrorText()
  const { budget, loading, error, pendingTools, setToolEnabled, refresh } =
    usePluginCapabilityBudget(pluginId)

  if (loading) {
    return (
      <div className="space-y-2" aria-busy="true" data-testid="plugin-capability-budget-loading">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-12 w-full" />
      </div>
    )
  }
  if (!budget) {
    return (
      <PluginDetailGroup title={t("title")} testId="plugin-capability-budget">
        <div className="space-y-2" role="alert">
          <p className="text-xs text-destructive">
            {t("loadFailed")} {errorText(error)}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pointer-coarse:h-10"
            onClick={() => void refresh()}
          >
            {t("retry")}
          </Button>
        </div>
      </PluginDetailGroup>
    )
  }
  // A plugin with no agent tools adds nothing to an agent's context; the tab
  // says nothing about a budget it does not spend.
  if (budget.tools.length === 0) return null

  const enabledCount = budget.tools.filter((tool) => tool.enabled).length
  const share = budget.totalTokens > 0 ? budget.enabledTokens / budget.totalTokens : 0

  const toggle = async (tool: PluginCapabilityTool, enabled: boolean) => {
    try {
      await setToolEnabled(tool.name, enabled)
    } catch (toggleError) {
      toast.error(t("toggleFailed", { tool: tool.name }), {
        description: errorText(toggleError),
      })
    }
  }

  return (
    <PluginDetailGroup
      title={t("title")}
      icon={<WrenchIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />}
      actions={
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {t("toolCount", { enabled: enabledCount, total: budget.tools.length })}
        </span>
      }
      testId="plugin-capability-budget"
    >
      <div className="space-y-3">
        <div className="space-y-1.5" data-testid="plugin-capability-budget-summary">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-sm font-semibold tabular-nums">
              {t("tokens", { count: budget.enabledTokens })}
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {t("ofTotal", { total: budget.totalTokens })}
            </span>
          </div>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="meter"
            aria-label={t("meterAria")}
            aria-valuemin={0}
            aria-valuemax={budget.totalTokens}
            aria-valuenow={budget.enabledTokens}
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${Math.round(share * 100)}%` }}
            />
          </div>
          <p className="text-[11px] text-muted-foreground">{t("explainer")}</p>
        </div>

        <ul className="divide-y" aria-label={t("listAria")}>
          {budget.tools.map((tool) => (
            <ToolRow
              key={tool.name}
              tool={tool}
              pending={pendingTools.includes(tool.name)}
              onToggle={(enabled) => void toggle(tool, enabled)}
            />
          ))}
        </ul>
      </div>
    </PluginDetailGroup>
  )
}

function ToolRow({
  tool,
  pending,
  onToggle,
}: {
  tool: PluginCapabilityTool
  pending: boolean
  onToggle: (enabled: boolean) => void
}) {
  const t = useTranslations("plugins.capabilityBudget")
  const [schemaOpen, setSchemaOpen] = useState(false)
  const hasSchema = Object.keys(tool.inputSchema).length > 0
  const switchId = `capability-tool-${tool.name}`
  return (
    <li
      className={cn("space-y-1 py-2 first:pt-0 last:pb-0", !tool.enabled && "opacity-70")}
      data-slot="capability-tool"
      data-tool={tool.name}
      data-enabled={tool.enabled}
      data-registered={tool.registered}
    >
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <label htmlFor={switchId} className="min-w-0 break-all font-mono text-xs font-medium">
              {tool.name}
            </label>
            <span className="shrink-0 rounded-sm bg-muted px-1 font-mono text-[10px] tabular-nums text-muted-foreground">
              {t("toolTokens", { count: tool.estimatedTokens })}
            </span>
            {!tool.registered ? (
              <span
                className="shrink-0 rounded-sm border px-1 text-[10px] text-muted-foreground"
                data-testid={`capability-tool-unregistered-${tool.name}`}
              >
                {t("notRegistered")}
              </span>
            ) : null}
            {!tool.enabled ? (
              <span className="shrink-0 text-[10px] text-warning-ink">{t("off")}</span>
            ) : null}
          </div>
          {tool.description ? (
            // Plugin-authored text, shown as written.
            <p className="line-clamp-2 break-words text-xs text-muted-foreground">
              {tool.description}
            </p>
          ) : null}
          {!tool.registered ? (
            <p className="text-[11px] text-muted-foreground">{t("notRegisteredHint")}</p>
          ) : null}
        </div>
        <Switch
          id={switchId}
          checked={tool.enabled}
          disabled={pending}
          onCheckedChange={(checked) => onToggle(checked === true)}
          aria-label={t("switchAria", { tool: tool.name })}
          className="mt-0.5 shrink-0"
        />
      </div>
      {hasSchema ? (
        <Collapsible open={schemaOpen} onOpenChange={setSchemaOpen}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-1 text-[11px] text-muted-foreground pointer-coarse:h-10"
              aria-label={
                schemaOpen
                  ? t("hideSchemaAria", { tool: tool.name })
                  : t("showSchemaAria", { tool: tool.name })
              }
            >
              <ChevronDownIcon
                className={cn("size-3 transition-transform", schemaOpen && "rotate-180")}
                aria-hidden="true"
              />
              {schemaOpen ? t("hideSchema") : t("showSchema")}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre
              className="min-w-0 whitespace-pre-wrap break-all rounded-md bg-muted/60 p-2 font-mono text-[11px]"
              data-testid={`capability-tool-schema-${tool.name}`}
            >
              {JSON.stringify(tool.inputSchema, null, 2)}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </li>
  )
}
