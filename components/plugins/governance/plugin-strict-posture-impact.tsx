"use client"

/**
 * What the Strict posture changes for the installed plugins (ADR-0271 §5),
 * shown under the Strict switch. Before Strict is on it previews the change;
 * while it is on it says what Strict is holding back. Both read the same
 * `computeStrictPostureImpact` result, so the two states can never describe
 * different rules: wildcard (`*`) egress stops, keeping only the named
 * domains, and declared permissions that would run silently ask before each
 * use unless the person allowed them.
 *
 * Plugins that declare no domains are absent on purpose: they have no network
 * under either posture.
 */

import { useMemo, useState } from "react"
import { ChevronDownIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { usePermissionDescription } from "@/hooks/plugins/use-permission-description"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import { useStrictPostureImpact } from "@/hooks/plugins/use-strict-posture-impact"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import { cn } from "@/lib/utils"

export interface PluginStrictPostureImpactProps {
  /** Whether Strict is on now: the impact is then current, not a preview. */
  strict: boolean
}

export function PluginStrictPostureImpact({ strict }: PluginStrictPostureImpactProps) {
  const t = useTranslations("plugins.governance.policy.impact")
  const { impact, loading } = useStrictPostureImpact()
  const [open, setOpen] = useState(false)

  const permissionGroups = useMemo(() => {
    const groups = new Map<string, PluginPermission[]>()
    for (const entry of impact?.permissions ?? []) {
      const permissions = groups.get(entry.pluginId) ?? []
      permissions.push(entry.permission)
      groups.set(entry.pluginId, permissions)
    }
    return [...groups].map(([pluginId, permissions]) => ({ pluginId, permissions }))
  }, [impact])

  if (loading || !impact) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t("loading")}
      </p>
    )
  }

  const state = strict ? "active" : "preview"
  if (impact.network.length === 0 && impact.permissions.length === 0) {
    return (
      <p
        className="text-xs text-muted-foreground"
        data-testid="plugin-strict-impact"
        data-state={state}
        data-empty="true"
      >
        {t(strict ? "activeNone" : "previewNone")}
      </p>
    )
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="space-y-1.5"
      data-testid="plugin-strict-impact"
      data-state={state}
    >
      <div className="text-xs text-foreground">
        <p>{t(strict ? "activeLead" : "previewLead")}</p>
        <ul className="list-disc pl-4" data-testid="plugin-strict-impact-summary">
          {impact.network.length > 0 ? (
            <li>{t("networkSummary", { network: impact.network.length })}</li>
          ) : null}
          {impact.permissions.length > 0 ? (
            <li>
              {t("permissionsSummary", {
                permissions: impact.permissions.length,
                plugins: permissionGroups.length,
              })}
            </li>
          ) : null}
        </ul>
      </div>
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 h-7 gap-1 px-2 text-xs pointer-coarse:h-10"
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", open && "rotate-180")}
            aria-hidden="true"
          />
          {t(open ? "hideDetails" : "showDetails")}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3">
        {impact.network.length > 0 ? (
          <section className="space-y-1" aria-labelledby="plugin-strict-impact-network">
            <h4 id="plugin-strict-impact-network" className="text-xs font-medium">
              {t("networkTitle")}
            </h4>
            <ul className="space-y-1">
              {impact.network.map((entry) => (
                <NetworkRow
                  key={entry.pluginId}
                  pluginId={entry.pluginId}
                  keptDomains={entry.keptDomains}
                />
              ))}
            </ul>
          </section>
        ) : null}
        {permissionGroups.length > 0 ? (
          <section className="space-y-1" aria-labelledby="plugin-strict-impact-permissions">
            <h4 id="plugin-strict-impact-permissions" className="text-xs font-medium">
              {t("permissionsTitle")}
            </h4>
            <ul className="space-y-1.5">
              {permissionGroups.map((group) => (
                <PermissionRow
                  key={group.pluginId}
                  pluginId={group.pluginId}
                  permissions={group.permissions}
                />
              ))}
            </ul>
          </section>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )
}

function NetworkRow({ pluginId, keptDomains }: { pluginId: string; keptDomains: string[] }) {
  const t = useTranslations("plugins.governance.policy.impact")
  const name = usePluginDisplayName(pluginId)
  return (
    <li className="min-w-0 text-xs" data-testid={`plugin-strict-impact-network-${pluginId}`}>
      <span className="font-medium">{name}</span>{" "}
      <span className="break-words text-muted-foreground">
        {keptDomains.length > 0
          ? t("networkKeeps", { domains: keptDomains.join(", ") })
          : t("networkNone")}
      </span>
    </li>
  )
}

function PermissionRow({
  pluginId,
  permissions,
}: {
  pluginId: string
  permissions: PluginPermission[]
}) {
  const name = usePluginDisplayName(pluginId)
  const describe = usePermissionDescription()
  return (
    <li className="min-w-0 text-xs" data-testid={`plugin-strict-impact-permissions-${pluginId}`}>
      <span className="font-medium">{name}</span>
      <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
        {permissions.map((permission) => (
          <li key={permission} className="break-words" data-permission={permission}>
            {describe(permission)}
          </li>
        ))}
      </ul>
    </li>
  )
}
