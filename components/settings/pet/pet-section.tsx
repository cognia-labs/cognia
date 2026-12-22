"use client"

/**
 * Settings → Pet (ADR-0273 §13). The phone's Me sub-page `/me/pet` renders
 * this same section.
 *
 * In the desktop app's main window it is a list-and-detail section like
 * Terminal or Memory: the pet's master switch over a rail of panes
 * (the pet itself, appearance, windows, pushes, deliveries, do not disturb), the pane named in the URL
 * (`?petPane=`, written by `petSettingsHref`) so a link from the figure's
 * menu, the agent's `pet_show`, the title bar or ⌘K lands where it points.
 *
 * On a paired phone or browser it shows the desktop's pet instead (the remote
 * pane), and where nothing reaches a pet it says which remedy applies. Which
 * one is decided by `usePetSettingsMode`.
 */

import { useCallback } from "react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { MonitorIcon, MonitorSmartphoneIcon, PawPrintIcon } from "lucide-react"

import { PanelTransition } from "@/components/settings/common/panel-transition"
import {
  SETTINGS_DETAIL_PANE_CLASS,
  SettingsMasterDetail,
} from "@/components/settings/common/settings-master-detail"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Switch } from "@/components/ui/switch"
import { usePetSettingsMode } from "@/hooks/pet/use-pet-settings-mode"
import { openDesktopPetWindow } from "@/lib/pet/commands"
import { usePetSettingsView } from "@/lib/pet/settings"
import {
  PET_PANE_PARAM,
  petSettingsPaneFromParam,
  type PetSettingsPane,
} from "@/lib/pet/settings-panes"
import type { PetSettingsUnavailableReason } from "@/lib/pet/settings-mode"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { destroyPetWindow } from "@/lib/tauri/pet-window"
import { DEFAULT_PET_DESKTOP_OVERLAY } from "@cognia/plugin-contract/types/pet/index"

import { PetAppearancePane } from "./pet-appearance-pane"
import { PetDeliveriesPane } from "./pet-deliveries-pane"
import { PetDndPane } from "./pet-dnd-pane"
import { PetPane } from "./pet-pane"
import { PetPushesPane } from "./pet-pushes-pane"
import { PetRemotePane } from "./pet-remote-pane"
import { PetSettingsNav } from "./pet-settings-nav"
import { PetWindowsPane } from "./pet-windows-pane"

export function PetSection() {
  const t = useTranslations("settings.pet")
  const resolution = usePetSettingsMode()

  return (
    <div
      data-testid="settings-pet-section"
      data-mode={resolution.mode}
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col gap-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 border-b border-border/60 pb-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <PawPrintIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 space-y-0.5">
            <h2 className="text-base font-semibold tracking-tight">{t("title")}</h2>
            <p className="text-xs text-pretty text-muted-foreground">
              {resolution.mode === "remote" ? t("remote.subheading") : t("description")}
            </p>
          </div>
        </div>
        {resolution.mode === "local" ? <PetEnabledSwitch /> : null}
      </div>

      {resolution.mode === "local" ? (
        <PetLocalPanes />
      ) : resolution.mode === "remote" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PetRemotePane />
        </div>
      ) : (
        <PetSettingsUnavailable reason={resolution.reason} />
      )}
    </div>
  )
}

/**
 * The pet's master switch. Turning the pet off takes the figure window with
 * it and clears the figure's own flag; turning it on is a summon, the one
 * path that opens the figure at its saved geometry and persists both flags in
 * order.
 */
function PetEnabledSwitch() {
  const t = useTranslations("settings.pet")
  const enabled = usePetSettingsView((s) => s?.petSettings?.enabled ?? true)
  const setEnabled = (next: boolean) => {
    if (next) {
      void openDesktopPetWindow()
      return
    }
    void destroyPetWindow()
    void updatePetSettings((latest) => ({
      ...latest,
      enabled: false,
      desktopPet: { ...(latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY), enabled: false },
    }))
  }
  return (
    <label className="flex items-center gap-2 text-sm" htmlFor="pet-enabled">
      <span>{t("enabled.label")}</span>
      <Switch id="pet-enabled" checked={enabled} onCheckedChange={setEnabled} />
    </label>
  )
}

function PetLocalPanes() {
  const t = useTranslations("settings.pet.nav")
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const activePane = petSettingsPaneFromParam(searchParams.get(PET_PANE_PARAM))

  const onSelect = useCallback(
    (pane: PetSettingsPane) => {
      const next = new URLSearchParams(searchParams.toString())
      next.set(PET_PANE_PARAM, pane)
      router.replace(`${pathname}?${next.toString()}`, { scroll: false })
    },
    [router, pathname, searchParams]
  )

  const panel = (() => {
    switch (activePane) {
      case "pet":
        return <PetPane />
      case "appearance":
        return <PetAppearancePane />
      case "windows":
        return <PetWindowsPane />
      case "pushes":
        return <PetPushesPane />
      case "deliveries":
        return <PetDeliveriesPane />
      case "dnd":
        return <PetDndPane />
    }
  })()

  return (
    <SettingsMasterDetail
      nav={(slot) => (
        <PetSettingsNav
          activeId={activePane}
          onSelect={onSelect}
          idPrefix={slot === "rail" ? "pet" : "pet-sheet"}
        />
      )}
      navTitle={t("title")}
      mobileTriggerLabel={t("mobileTrigger")}
      activeKey={activePane}
      activeLabel={t(`items.${activePane}.label`)}
      navWidth={240}
      triggerTestId="pet-mobile-nav-trigger"
    >
      <div className={SETTINGS_DETAIL_PANE_CLASS}>
        <section
          aria-labelledby={`pet-pane-${activePane}`}
          className="min-h-0 flex-1 overflow-y-auto p-4"
          data-testid="pet-pane-body"
          data-pane={activePane}
        >
          <div className="mb-3 space-y-0.5">
            <h3 id={`pet-pane-${activePane}`} className="text-sm font-semibold">
              {t(`items.${activePane}.label`)}
            </h3>
            <p className="text-xs text-muted-foreground">{t(`items.${activePane}.description`)}</p>
          </div>
          <PanelTransition activeKey={activePane}>{panel}</PanelTransition>
        </section>
      </div>
    </SettingsMasterDetail>
  )
}

/** Each reason has its own remedy: pair, update the desktop, or open the main window. */
function PetSettingsUnavailable({ reason }: { reason: PetSettingsUnavailableReason }) {
  const t = useTranslations("settings.pet.unavailable")
  return (
    <Empty data-testid="pet-settings-unavailable" data-reason={reason} className="border-none">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          {reason === "secondary-window" ? <MonitorIcon /> : <MonitorSmartphoneIcon />}
        </EmptyMedia>
        <EmptyTitle>{t(`${reason}.title`)}</EmptyTitle>
        <EmptyDescription>{t(`${reason}.description`)}</EmptyDescription>
      </EmptyHeader>
      {reason === "unpaired" ? (
        <EmptyContent>
          <Button asChild size="sm">
            <Link href="/pair">{t("unpaired.action")}</Link>
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  )
}

export default PetSection
