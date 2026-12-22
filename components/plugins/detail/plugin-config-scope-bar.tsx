"use client"

// The Configure tab's two switches and what the chosen scope means.
//
// Scope (ADR-0271 §7): Global is the plugin's own saved config. Workspace is
// the config the cogset bound to the open workspace gives the plugin. Each
// workspace state says why it can or cannot be edited, rather than hiding the
// switch: no workspace is open, the workspace binds no cogset, the cogset
// leaves this plugin out, the cogset is edited on the host this device
// mirrors, or it is editable (inheriting the global values until it has its
// own).
//
// View: Form and JSON edit the same draft. Switching scope with unsaved
// changes would drop them, and switching to the form with JSON that does not
// parse would too, so those switches wait until the draft is saved,
// discarded or valid.

import { useTranslations } from "next-intl"
import { BracesIcon, GlobeIcon, InfoIcon, FolderIcon, ListIcon } from "lucide-react"

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type {
  PluginConfigScope,
  PluginWorkspaceConfigScope,
} from "@/lib/plugin/cogset/config-scopes"
import { cn } from "@/lib/utils"

export type PluginConfigView = "form" | "json"

export interface PluginConfigScopeBarProps {
  scope: PluginConfigScope
  onScopeChange: (scope: PluginConfigScope) => void
  view: PluginConfigView
  onViewChange: (view: PluginConfigView) => void
  workspace: PluginWorkspaceConfigScope | null
  /** Unsaved changes: the scope cannot change until they are saved or discarded. */
  scopeLocked: boolean
  /** The JSON does not parse: the form view would lose it. */
  formLocked: boolean
  /** No editable scope is on screen, so there is no view to switch. */
  viewDisabled?: boolean
}

export function PluginConfigScopeBar({
  scope,
  onScopeChange,
  view,
  onViewChange,
  workspace,
  scopeLocked,
  formLocked,
  viewDisabled = false,
}: PluginConfigScopeBarProps) {
  const t = useTranslations("plugins.configForm.scope")
  const workspaceName = workspace && !("unbound" in workspace) ? workspace.cogsetName : null
  return (
    <div className="space-y-1" data-testid="plugin-config-scope-bar">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={scope}
          onValueChange={(next) => {
            if (next === "global" || next === "workspace") onScopeChange(next)
          }}
          aria-label={t("scopeAria")}
          className="min-w-0 max-w-full"
        >
          <ToggleGroupItem
            value="global"
            className="h-7 gap-1 text-xs pointer-coarse:h-10"
            disabled={scopeLocked && scope !== "global"}
            data-testid="plugin-config-scope-global"
          >
            <GlobeIcon className="size-3.5" aria-hidden="true" />
            {t("global")}
          </ToggleGroupItem>
          <ToggleGroupItem
            value="workspace"
            className="h-7 min-w-0 gap-1 text-xs pointer-coarse:h-10"
            disabled={workspace === null || (scopeLocked && scope !== "workspace")}
            data-testid="plugin-config-scope-workspace"
          >
            <FolderIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">
              {workspaceName ? t("workspaceNamed", { name: workspaceName }) : t("workspace")}
            </span>
          </ToggleGroupItem>
        </ToggleGroup>

        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={view}
          onValueChange={(next) => {
            if (next === "form" || next === "json") onViewChange(next)
          }}
          aria-label={t("viewAria")}
          className="ml-auto"
          disabled={viewDisabled}
        >
          <ToggleGroupItem
            value="form"
            className="h-7 gap-1 text-xs pointer-coarse:h-10"
            disabled={viewDisabled || (formLocked && view !== "form")}
            data-testid="plugin-config-view-form"
          >
            <ListIcon className="size-3.5" aria-hidden="true" />
            {t("form")}
          </ToggleGroupItem>
          <ToggleGroupItem
            value="json"
            className="h-7 gap-1 text-xs pointer-coarse:h-10"
            disabled={viewDisabled}
            data-testid="plugin-config-view-json"
          >
            <BracesIcon className="size-3.5" aria-hidden="true" />
            {t("json")}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      {scopeLocked ? (
        <p className="text-[11px] text-muted-foreground">{t("scopeLocked")}</p>
      ) : formLocked ? (
        <p className="text-[11px] text-muted-foreground">{t("formLocked")}</p>
      ) : null}
    </div>
  )
}

export interface PluginConfigScopeNoticeProps {
  scope: PluginConfigScope
  workspace: PluginWorkspaceConfigScope | null
  /** For the global scope: the applied cogset a save is recorded on, by name. */
  writesThroughTo?: string | null
  /** False on a device that mirrors a host, where the global settings are read-only. */
  globalEditable?: boolean
}

/** One line on what the chosen scope is and what saving it does. */
export function PluginConfigScopeNotice({
  scope,
  workspace,
  writesThroughTo,
  globalEditable = true,
}: PluginConfigScopeNoticeProps) {
  const t = useTranslations("plugins.configForm.scope")
  let text: string
  let blocked = false
  if (scope === "global" && !globalEditable) {
    text = t("globalMirrored")
    blocked = true
  } else if (scope === "global") {
    text = writesThroughTo ? t("globalWritesThrough", { name: writesThroughTo }) : t("globalHint")
  } else if (workspace === null) {
    text = t("noWorkspace")
    blocked = true
  } else if ("unbound" in workspace) {
    text = t("unbound")
    blocked = true
  } else if (!workspace.member) {
    text = t("notMember", { name: workspace.cogsetName })
    blocked = true
  } else if (!workspace.editable) {
    text = t("mirrored", { name: workspace.cogsetName })
    blocked = true
  } else {
    const base = workspace.inherited
      ? t("inherited", { name: workspace.cogsetName })
      : t("own", { name: workspace.cogsetName })
    const reach = workspace.applied
      ? t("appliedNow", { name: workspace.cogsetName })
      : t("appliedLater", { name: workspace.cogsetName })
    text = `${base} ${reach}`
  }
  return (
    <p
      className={cn(
        "flex items-start gap-1.5 text-xs",
        blocked ? "text-warning-ink" : "text-muted-foreground"
      )}
      data-testid="plugin-config-scope-notice"
      data-blocked={blocked || undefined}
    >
      <InfoIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  )
}
