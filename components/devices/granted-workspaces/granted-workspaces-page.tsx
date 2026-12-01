"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { FolderLockIcon } from "lucide-react"

import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  useGrantedWorkspaces,
  type UseGrantedWorkspacesOptions,
} from "@/hooks/devices/use-granted-workspaces"
import { cn } from "@/lib/utils"

import { GrantedWorkspaceBrowser } from "./granted-workspace-browser"
import type { GrantedWorkspaceFs } from "./granted-workspace-fs"

export interface GrantedWorkspacesPageProps {
  /** Test seams; default to the paired Host. */
  grants?: UseGrantedWorkspacesOptions
  fs?: GrantedWorkspaceFs
}

/**
 * `/devices/granted-workspaces`: the files a restricted paired device may open
 * on its Host (ADR-0245). Such a device holds no Host capability, so it has no
 * projects or sessions to reach files through; its owner grants it single
 * workspaces instead, and this page lists them and browses one at a time.
 */
export function GrantedWorkspacesPage({ grants, fs }: GrantedWorkspacesPageProps) {
  const t = useTranslations("devices.grantedWorkspaces")
  const { status, workspaces, error, refresh } = useGrantedWorkspaces(grants)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)

  // A grant revoked on the Host disappears from the list on refresh, and the
  // browser for it goes with it. A single grant opens directly.
  const selected =
    workspaces?.find((workspace) => workspace.workspaceId === selectedId) ??
    (workspaces?.length === 1 ? workspaces[0] : null)

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-testid="granted-workspaces-page">
      <FeaturePageHeader
        variant="management"
        icon={<FolderLockIcon className="size-5" />}
        back={{ label: t("back"), href: "/devices", testId: "granted-workspaces-back" }}
        title={t("title")}
        description={t("description")}
        refresh={{
          label: t("refresh"),
          onSelect: refresh,
          busy: status === "loading",
          testId: "granted-workspaces-refresh",
        }}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:flex-row">
        {status === "idle" || (status === "ready" && workspaces === null) ? (
          <div className="max-w-prose space-y-1" data-testid="granted-workspaces-not-restricted">
            <h2 className="text-sm font-medium">{t("notRestrictedTitle")}</h2>
            <p className="text-sm text-muted-foreground">{t("notRestrictedBody")}</p>
          </div>
        ) : status === "error" ? (
          <div className="space-y-2" data-testid="granted-workspaces-error">
            <p className="text-sm text-destructive">{t("loadError", { error: error ?? "" })}</p>
            <Button size="sm" variant="outline" onClick={refresh}>
              {t("retry")}
            </Button>
          </div>
        ) : status === "loading" && !workspaces ? (
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        ) : workspaces && workspaces.length === 0 ? (
          <div className="max-w-prose space-y-1" data-testid="granted-workspaces-empty">
            <h2 className="text-sm font-medium">{t("emptyTitle")}</h2>
            <p className="text-sm text-muted-foreground">{t("emptyBody")}</p>
          </div>
        ) : (
          <>
            <nav aria-label={t("listLabel")} className="shrink-0 md:w-64">
              <ul className="space-y-1" data-testid="granted-workspaces-list">
                {workspaces?.map((workspace) => {
                  const active = workspace.workspaceId === selected?.workspaceId
                  return (
                    <li key={workspace.workspaceId}>
                      <button
                        type="button"
                        className={cn(
                          "flex w-full flex-col items-start gap-1 rounded-md border px-3 py-2 text-left disabled:cursor-not-allowed disabled:opacity-60",
                          active ? "border-primary bg-accent" : "hover:bg-accent/50"
                        )}
                        aria-current={active ? "true" : undefined}
                        disabled={dirty && !active}
                        title={dirty && !active ? t("unsavedSwitch") : undefined}
                        onClick={() => setSelectedId(workspace.workspaceId)}
                        data-testid={`granted-workspace-${workspace.workspaceId}`}
                      >
                        <span className="truncate text-sm font-medium">
                          {workspace.displayName}
                        </span>
                        <span className="flex gap-1">
                          {workspace.capabilities.map((capability) => (
                            <Badge key={capability} variant="secondary" className="text-[10px]">
                              {capability === "files.read"
                                ? t("capabilities.read")
                                : t("capabilities.write")}
                            </Badge>
                          ))}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </nav>
            <section className="flex min-h-0 min-w-0 flex-1 flex-col">
              {selected ? (
                <GrantedWorkspaceBrowser
                  key={selected.workspaceId}
                  workspace={selected}
                  fs={fs}
                  onDirtyChange={setDirty}
                />
              ) : (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="granted-workspaces-choose"
                >
                  {t("choose")}
                </p>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
