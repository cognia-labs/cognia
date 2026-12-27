"use client"

// Capabilities tab — what the plugin offers, each thing once.
//
//   1. Agent tools: every tool with its context cost and a switch, under the
//      token budget they add to an agent turn (`PluginCapabilityBudget`).
//   2. Capabilities: the manifest's declaration in one group. The capability
//      categories print their names (`capabilityLabel`); a `contributes` key
//      is listed beside them only when no capability already names it, and
//      the activation events sit in the same group.
//   3. CLI tools and Pi packages the manifest ships.
//   4. Runtime contributions: what the running plugin registered, by
//      registry, without the tools (they are listed, with their switches,
//      in 1).
//   5. The workflows subscribed to its triggers.
//
// The tab used to print the declaration three times over: the capability
// badges, the same names again as `contributes` badges, and the runtime tools
// a third time under the contributions, now beside their own switches.

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"
import { capabilityLabel } from "../plugin-capabilities"
import { Badge } from "@/components/ui/badge"
import { PluginDetailGroup } from "./plugin-detail-group"
import { Skeleton } from "@/components/ui/skeleton"
import { usePluginRow } from "@/hooks/plugins"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { PluginCapabilityBudget } from "./plugin-capability-budget"
import { PluginContributedTab } from "./plugin-contributed-tab"
import { PluginTriggersTab } from "./plugin-triggers-tab"
import { PluginCliToolsSection } from "./plugin-cli-tools-section"
import { PluginPersistentProcessesSection } from "./plugin-persistent-processes-section"
import { PluginPiPackagesSection } from "./plugin-pi-packages-section"

/** Runtime contribution groups the tab shows elsewhere. */
const SHOWN_ABOVE = ["tools"] as const

interface DeclaredBadge {
  key: string
  label: string
  /** Printed as written (an id the catalogue has no name for). */
  raw: boolean
}

/**
 * The manifest's capability categories, then each `contributes` key that
 * none of them already names (by id or by printed name). Pure.
 */
export function declaredCapabilityBadges(
  capabilities: readonly string[],
  contributes: readonly string[],
  nameCapability: (id: string) => { label: string; known: boolean },
  nameContribution: (key: string) => string | null
): { capabilities: DeclaredBadge[]; contributions: DeclaredBadge[] } {
  const capabilityBadges = [...new Set(capabilities)].map((id) => {
    const { label, known } = nameCapability(id)
    return { key: id, label, raw: !known }
  })
  const taken = new Set(
    capabilityBadges.flatMap((badge) => [badge.key.toLowerCase(), badge.label.toLowerCase()])
  )
  const contributionBadges: DeclaredBadge[] = []
  for (const key of contributes) {
    const named = nameContribution(key)
    const label = named ?? key
    if (taken.has(key.toLowerCase()) || taken.has(label.toLowerCase())) continue
    taken.add(key.toLowerCase())
    taken.add(label.toLowerCase())
    contributionBadges.push({ key, label, raw: named === null })
  }
  return { capabilities: capabilityBadges, contributions: contributionBadges }
}

export function PluginDetailCapabilities({ pluginId }: { pluginId: string }) {
  const t = useTranslations("plugins.detail")
  const tCapability = useTranslations("plugins.categorySidebar")
  const tContributed = useTranslations("plugins.detail.contributed")
  const tBudget = useTranslations("plugins.capabilityBudget")
  const rowState = usePluginRow(pluginId)

  if (rowState.state === "loading") {
    return (
      <div className="space-y-3" data-testid="plugin-detail-capabilities-loading" aria-busy="true">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    )
  }
  if (rowState.state === "not-found") {
    return <p className="text-sm text-muted-foreground">{t("notFound")}</p>
  }
  const plugin = rowState.row

  const manifest = plugin.manifest as {
    contributes?: Record<string, unknown>
    activationEvents?: string[]
  }
  const declared = declaredCapabilityBadges(
    plugin.capabilities,
    manifest.contributes ? Object.keys(manifest.contributes) : [],
    (id) => capabilityLabel(tCapability as never, id),
    // Manifest contribution fields share their names with the runtime
    // contribution groups where one exists.
    (key) => (tContributed.has(key as never) ? tContributed(key as never) : null)
  )
  const activations = manifest.activationEvents ?? []
  const showDeclared =
    declared.capabilities.length > 0 || declared.contributions.length > 0 || activations.length > 0

  return (
    <div className="space-y-4">
      <PluginCapabilityBudget pluginId={pluginId} />

      {showDeclared && (
        <PluginDetailGroup title={t("capabilitiesTitle")} testId="plugin-detail-capability-list">
          <div className="space-y-2">
            {declared.capabilities.length > 0 && (
              <BadgeRow badges={declared.capabilities} testId="plugin-detail-capability-badges" />
            )}
            {declared.contributions.length > 0 && (
              <LabeledRow label={t("contributes")}>
                <BadgeRow
                  badges={declared.contributions}
                  testId="plugin-detail-contribution-badges"
                />
              </LabeledRow>
            )}
            {activations.length > 0 && (
              <LabeledRow label={t("activation")}>
                <div className="flex min-w-0 flex-wrap gap-1.5">
                  {activations.map((ev) => (
                    // Activation events are contract strings (`onCommand:x`),
                    // shown as written.
                    <Badge key={ev} variant="outline" className="max-w-full font-mono text-[11px]">
                      <span className="truncate">{ev}</span>
                    </Badge>
                  ))}
                </div>
              </LabeledRow>
            )}
          </div>
        </PluginDetailGroup>
      )}

      <PluginCliToolsSection manifest={plugin.manifest as unknown as PluginManifest} />

      <PluginPersistentProcessesSection
        pluginId={pluginId}
        manifest={plugin.manifest as unknown as PluginManifest}
      />

      <PluginPiPackagesSection
        pluginId={pluginId}
        manifest={plugin.manifest as unknown as PluginManifest}
      />

      <PluginDetailGroup title={t("runtimeContributions")}>
        <PluginContributedTab
          pluginId={pluginId}
          exclude={SHOWN_ABOVE}
          excludedOnlyMessage={tBudget("otherContributionsNone")}
        />
      </PluginDetailGroup>

      {/* Titled by itself ("Subscribed workflows"); a second heading above
          it used to say the same thing twice. */}
      <PluginTriggersTab pluginId={pluginId} />
    </div>
  )
}

function BadgeRow({ badges, testId }: { badges: readonly DeclaredBadge[]; testId: string }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-1.5" data-testid={testId}>
      {badges.map((badge) => (
        <Badge
          key={badge.key}
          variant="outline"
          className={badge.raw ? "font-mono text-[11px]" : "text-xs"}
          title={badge.key}
        >
          {badge.label}
        </Badge>
      ))}
    </div>
  )
}

/** A small muted label above a row of badges; stacks the same at every width. */
function LabeledRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      {children}
    </div>
  )
}
