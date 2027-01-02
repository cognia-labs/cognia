"use client"

/**
 * Settings → Appearance: a nav on the left, one panel on the right.
 *
 * The split belongs to `SettingsMasterDetail`, which sizes the nav off this
 * pane's own width. `appearance` is one of the shell's `FILL_HEIGHT_SECTIONS`,
 * so the panel scrolls here and not in the shell. Resetting the section is the
 * shell's `SectionResetButton`; taking the settings along as a file is
 * `AppearanceConfigMenu`, in the shell's header next to it.
 */
import { useState } from "react"
import { createPortal } from "react-dom"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  PluginExtensionSlot,
  usePluginSlotHasExtensions,
} from "@/components/plugins/plugin-extension-slot"
import { PanelTransition } from "@/components/settings/common/panel-transition"
import { SettingsMasterDetail } from "@/components/settings/common/settings-master-detail"
import { AppearanceConfigMenu } from "./components/appearance-config-menu"
import { AppearanceNav } from "./components/appearance-nav"
import { AppearancePreview } from "./components/appearance-preview"
import { PanelFrame, PanelFrameProvider } from "./components/panel-frame"
import { APPEARANCE_NAV, resolveAppearancePanel, type AppearancePanelId } from "./nav-config"
import { ComponentsPanel } from "./panels/components-panel"
import { PalettePanel } from "./panels/palette-panel"
import { PersonalizationPanel } from "./panels/personalization-panel"
import { StylePanel } from "./panels/style-panel"
import { AppearanceTypographyPanel } from "./panels/typography-panel"
import { A11yTab } from "./tabs/a11y-tab"
import { AdvancedTab } from "./tabs/advanced-tab"
import { CursorTab } from "./tabs/cursor-tab"
import { ThemePackTab } from "./tabs/theme-pack-tab"
import { WallpaperTab } from "./tabs/wallpaper-tab"
import { UnsavedEditsGuard, useLeavePanel } from "./unsaved-edits"

const PANEL_PARAM = "appearanceTab"

/** The palette and components panels frame themselves: they have actions of their own. */
const PANELS: Record<
  Exclude<AppearancePanelId, "palette" | "components">,
  () => React.ReactNode
> = {
  style: () => <StylePanel />,
  wallpaper: () => <WallpaperTab />,
  typography: () => <AppearanceTypographyPanel />,
  cursor: () => <CursorTab />,
  personalization: () => <PersonalizationPanel />,
  packs: () => <ThemePackTab />,
  a11y: () => <A11yTab />,
  advanced: () => <AdvancedTab />,
  plugins: () => <PluginExtensionSlot point="settings.appearance" className="space-y-2" />,
}

/** Panels whose changes do not show on the panel itself. */
const PREVIEWED: ReadonlySet<AppearancePanelId> = new Set(["style", "typography"])

export interface AppearanceSectionProps {
  /**
   * On the phone's `/me/appearance` the page shell owns the title and the
   * scroll, so panels flow in it instead of scrolling inside themselves.
   */
  embeddedInMobileSubPage?: boolean
  /** Where the settings shell wants this section's own header buttons. */
  headerActionsTarget?: HTMLElement | null
}

export function AppearanceSection(props: AppearanceSectionProps) {
  return (
    <UnsavedEditsGuard>
      <AppearancePanels {...props} />
    </UnsavedEditsGuard>
  )
}

function AppearancePanels({
  embeddedInMobileSubPage = false,
  headerActionsTarget = null,
}: AppearanceSectionProps) {
  const t = useTranslations("settings.appearance")
  const router = useRouter()
  const searchParams = useSearchParams()
  const leave = useLeavePanel()
  const [narrowActions, setNarrowActions] = useState<HTMLElement | null>(null)
  const pluginsAvailable = usePluginSlotHasExtensions("settings.appearance")
  const active = resolveAppearancePanel(searchParams.get(PANEL_PARAM), pluginsAvailable)

  const open = (id: AppearancePanelId) => {
    if (id === active) return
    leave(() => {
      const next = new URLSearchParams(searchParams.toString())
      next.set(PANEL_PARAM, id)
      router.replace(`?${next.toString()}`, { scroll: false })
    })
  }

  const label = t(`nav.items.${active}`)
  return (
    <>
      {headerActionsTarget ? createPortal(<AppearanceConfigMenu />, headerActionsTarget) : null}
      <SettingsMasterDetail
        plain
        nav={() => (
          <AppearanceNav
            groups={APPEARANCE_NAV}
            activeId={active}
            onSelect={open}
            hiddenIds={pluginsAvailable ? [] : ["plugins"]}
          />
        )}
        navTitle={t("nav.title")}
        mobileTriggerLabel={label}
        mobileActions={<div ref={setNarrowActions} className="ml-auto flex items-center gap-2" />}
        activeKey={active}
        navWidth={168}
        triggerTestId="appearance-mobile-nav-trigger"
        className={embeddedInMobileSubPage ? "flex-none" : undefined}
      >
        <PanelFrameProvider value={{ flow: embeddedInMobileSubPage, narrowActions }}>
          <PanelTransition
            activeKey={active}
            className={embeddedInMobileSubPage ? "min-w-0" : "h-full min-h-0 min-w-0"}
          >
            {active === "palette" ? (
              <PalettePanel />
            ) : active === "components" ? (
              <ComponentsPanel title={label} onOpenPanel={open} />
            ) : (
              <PanelFrame title={label}>
                {PREVIEWED.has(active) ? <AppearancePreview className="mb-6" /> : null}
                {PANELS[active]()}
              </PanelFrame>
            )}
          </PanelTransition>
        </PanelFrameProvider>
      </SettingsMasterDetail>
    </>
  )
}
