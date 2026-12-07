"use client"

/**
 * The data class of one workspace, on its Environments tab (ADR-0188 D30,
 * ADR-0268).
 *
 * Router + Fusion decides which providers may receive a run's content from its
 * data class: restricted work never reaches a provider the person has not
 * granted restricted data, nor an aggregator whose destination cannot be
 * proven. The account sets a default in Router + Fusion settings; a workspace
 * may only raise it (`resolveDataClass`), so this picker offers the account
 * default and the classes above it, and a stored label at or below the default
 * reads as the default.
 *
 * Every Router + Fusion route reads it (chat Cascade and Panel, Squad and
 * workflow fusion actions, delegate, ledgered utilities), whether or not a run
 * is in flight, so it is a property of the workspace, not of a switch.
 */

import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { DATA_CLASSES, type DataClass } from "@cognia/router-fusion/contracts/schemas"
import {
  normalizeRouterFusionSettings,
  resolveDataClass,
} from "@cognia/router-fusion/settings/settings"
import { saveRouterFusionSettings } from "@/lib/router-fusion/settings/save-router-fusion-settings"
import { useSettingsStore } from "@/stores/settings"

/** The picker's value for "no label of its own". */
const ACCOUNT_DEFAULT = "account-default"

export interface WorkspaceDataClassProps {
  /** The workspace (project) whose label is shown and set. */
  projectId: string
  /** Test seam; the default writes through the one Router + Fusion settings writer. */
  save?: typeof saveRouterFusionSettings
}

export function WorkspaceDataClass({
  projectId,
  save = saveRouterFusionSettings,
}: WorkspaceDataClassProps) {
  const t = useTranslations("routerFusion.settings.dataClass")
  const stored = useSettingsStore((state) => state.settings?.routerFusion)
  const settings = normalizeRouterFusionSettings(stored)
  const rank = (dataClass: DataClass) => DATA_CLASSES.indexOf(dataClass)
  const accountDefault = settings.defaultDataClass
  const effective = resolveDataClass(settings, projectId)
  const value = effective === accountDefault ? ACCOUNT_DEFAULT : effective
  const raises = DATA_CLASSES.filter((dataClass) => rank(dataClass) > rank(accountDefault))

  const choose = (next: string) => {
    void save((current) => {
      const { [projectId]: _previous, ...others } = current.dataClassByWorkspaceId
      const label = (DATA_CLASSES as readonly string[]).includes(next) ? (next as DataClass) : null
      return { dataClassByWorkspaceId: label ? { ...others, [projectId]: label } : others }
    }).catch(() => {
      toast.error(t("workspace.saveFailed"))
    })
  }

  return (
    <section
      className="space-y-1.5"
      aria-labelledby={`workspace-data-class-${projectId}`}
      data-testid="workspace-data-class"
    >
      <Label id={`workspace-data-class-${projectId}`} className="text-xs font-medium">
        {t("workspace.title")}
      </Label>
      <Select value={value} onValueChange={choose}>
        <SelectTrigger className="h-8 w-56 text-xs" aria-label={t("workspace.title")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ACCOUNT_DEFAULT}>
            {t("workspace.accountDefault", { dataClass: t(accountDefault) })}
          </SelectItem>
          {raises.map((dataClass) => (
            <SelectItem key={dataClass} value={dataClass}>
              {t(dataClass)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-[11px] text-muted-foreground">{t("workspace.desc")}</p>
    </section>
  )
}
