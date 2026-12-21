"use client"

// Unified Subscription settings section (ADR-0025). Master/detail shell — a
// grouped nav on the left, one panel on the right. Mirrors `appearance-section.tsx`
// / `ocr-section.tsx`, the house pattern for sections with more entries than a
// tab strip can carry. `SettingsMasterDetail` owns the split: the rail tiers off
// the pane's own width (full → compact → icon → drawer) rather than the
// viewport, which this pane never gets.
// `subscription` is a member of the shell's `FILL_HEIGHT_SECTIONS`, so this
// component owns its own scroll and fills the frame.
//
// This replaced two nested tab strips (provider Tabs → Anthropic inner Tabs)
// plus two cards — import/export and cloud sync — that hung off the bottom of
// the section with no nav entry at all, below however far the active tab
// happened to scroll. Both are now first-class panels under `vaultGroup`.
// See `nav-config.ts` for the grouping rationale and the legacy `?subTab=` /
// `?innerTab=` deep-link mapping.
//
// URL params:
//   ?subTab=<panel>   — the active panel id (single source of truth).
//   ?innerTab=<inner> — legacy, Anthropic-only; still resolved, never written.

import { useTranslations } from "next-intl"
import { useRouter, useSearchParams } from "next/navigation"
import { ZapIcon } from "lucide-react"

import {
  CLAUDE_CODE_RELATED,
  RelatedSectionsStrip,
} from "@/components/settings/common/related-sections-strip"
import { Label } from "@/components/ui/label"

import { PanelTransition } from "@/components/settings/common/panel-transition"
import {
  SETTINGS_DETAIL_PANE_CLASS,
  SettingsMasterDetail,
} from "@/components/settings/common/settings-master-detail"

import { CloudSyncCard } from "./cloud-sync-card"
import { ImportExportButtons } from "./import-export-buttons"
import { ProviderTabCodex } from "./provider-tab-codex"
import { ProviderTabCommandcode } from "./provider-tab-commandcode"
import { useSubscriptionProviders } from "@/lib/subscription/core/hooks"
import { useSubscriptionDisplayLocale } from "@/lib/subscription/core/provider-i18n"
import { ManagedProviderPanel } from "./panels/managed-provider-panel"
import type { SubscriptionProviderDefinition } from "@/lib/subscription/core/provider-registry"
import { ProviderTabOpencode } from "./provider-tab-opencode"
import { ClaudeAccountPanel } from "./panels/claude-account-panel"
import { SubscriptionNav } from "./components/subscription-nav"
import { AccountCenter } from "./account-center"
import dynamic from "next/dynamic"
import { SubscriptionOverviewTab } from "./tabs/overview-tab"
import { SubscriptionSettingsTab } from "./tabs/settings-tab"
const SubscriptionUsageTab = dynamic(
  () => import("./tabs/usage-tab").then((m) => m.SubscriptionUsageTab),
  { ssr: false }
)
import {
  buildSubscriptionNavGroups,
  resolveSubscriptionPanel,
  type SubscriptionPanelId,
} from "./nav-config"

const SUBTAB_PARAM = "subTab"
const INNER_TAB_PARAM = "innerTab"

function renderPanel(
  panel: SubscriptionPanelId,
  onRequestAddAccount: () => void,
  providers: SubscriptionProviderDefinition[],
  requestedSubTab: string | null
) {
  switch (panel) {
    case "overview":
      return <SubscriptionOverviewTab onRequestAddAccount={onRequestAddAccount} />
    case "usage":
      return <SubscriptionUsageTab />
    case "probes":
      return <SubscriptionSettingsTab />
    case "accounts":
      return <AccountCenter />
    case "claude":
      return <ClaudeAccountPanel />
    case "codex":
      return <ProviderTabCodex />
    case "opencode":
      return <ProviderTabOpencode />
    case "commandcode":
      return <ProviderTabCommandcode />
    case "backup":
      return <ImportExportButtons />
    case "sync":
      return <CloudSyncCard />
    default: {
      const groupVariants = providers.filter(
        (entry) => entry.groupId === panel && entry.available !== false
      )
      if (groupVariants.length > 0) {
        const initialVariant =
          groupVariants.find((entry) => entry.id === requestedSubTab) ?? groupVariants[0]
        return (
          <ManagedProviderPanel
            key={panel}
            provider={initialVariant}
            variants={groupVariants}
            initialVariantId={initialVariant.id}
            onManageAccounts={onRequestAddAccount}
          />
        )
      }
      const provider = providers.find((entry) => entry.id === panel)
      return provider ? (
        <ManagedProviderPanel
          key={provider.id}
          provider={provider}
          onManageAccounts={onRequestAddAccount}
        />
      ) : null
    }
  }
}

export function SubscriptionSection() {
  const t = useTranslations("subscription")
  const router = useRouter()
  const searchParams = useSearchParams()
  const providers = useSubscriptionProviders()
  const locale = useSubscriptionDisplayLocale()
  const groups = buildSubscriptionNavGroups(providers, locale)
  const items = groups.flatMap((group) => group.items)

  const requestedSubTab = searchParams.get(SUBTAB_PARAM)
  const activePanel = resolveSubscriptionPanel(
    requestedSubTab,
    searchParams.get(INNER_TAB_PARAM),
    new Set(items.map((item) => item.id)),
    providers
  )

  const select = (id: SubscriptionPanelId) => {
    const params = new URLSearchParams(searchParams.toString())
    params.set(SUBTAB_PARAM, id)
    // The panel id is now self-contained; a stale `innerTab` would outrank it
    // on the next read (see `resolveSubscriptionPanel`), so drop it.
    params.delete(INNER_TAB_PARAM)
    router.replace(`?${params.toString()}`, { scroll: false })
  }

  // The Overview panel's empty state routes to the unified owner of add flows.
  const goToAccounts = () => select("accounts")

  const navNode = <SubscriptionNav groups={groups} activeId={activePanel} onSelect={select} />

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="space-y-1">
        <Label className="flex items-center gap-2">
          <ZapIcon className="size-4" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      <RelatedSectionsStrip current="subscription" targets={CLAUDE_CODE_RELATED} />

      <SettingsMasterDetail
        nav={() => navNode}
        navTitle={t("nav.title")}
        mobileTriggerLabel={t("nav.mobileTrigger")}
        activeKey={activePanel}
        activeLabel={(() => {
          const currentItem = items.find((item) => item.id === activePanel)
          if (currentItem?.localize && (!t.has || t.has(`nav.items.${activePanel}.label`))) {
            return t(`nav.items.${activePanel}.label`)
          }
          return currentItem?.label ?? t(`nav.items.${activePanel}.label`)
        })()}
        navWidth={280}
        triggerTestId="subscription-mobile-nav-trigger"
      >
        {/* Detail. `@container/subscription-pane`: panels are now a fixed-ish
            width regardless of viewport, so any multi-column layout inside them
            must size off this box, not the window (same as the appearance and
            hooks panes). */}
        <div className={SETTINGS_DETAIL_PANE_CLASS}>
          <div
            className="@container/subscription-pane min-h-0 flex-1 overflow-y-auto p-3"
            data-testid="subscription-panel-body"
          >
            <PanelTransition activeKey={activePanel}>
              {renderPanel(activePanel, goToAccounts, providers, requestedSubTab)}
            </PanelTransition>
          </div>
        </div>
      </SettingsMasterDetail>
    </div>
  )
}
