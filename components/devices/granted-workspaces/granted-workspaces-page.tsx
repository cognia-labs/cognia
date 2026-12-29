"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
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
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import {
  getRuntimeTargetScopeKey,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import type { readGrantedHistory } from "@/lib/devices/workspace-grants"
import { GrantedWorkspaceHistory } from "./granted-workspace-history"

import { GrantedWorkspaceBrowser } from "./granted-workspace-browser"
import type { GrantedWorkspaceFs } from "./granted-workspace-fs"

export interface GrantedWorkspacesPageProps {
  /** Test seams; default to the paired Host. */
  grants?: UseGrantedWorkspacesOptions
  fs?: GrantedWorkspaceFs
  readHistory?: typeof readGrantedHistory
}

/**
 * `/devices/granted-workspaces`: the files and history a paired device may open
 * on its Host (ADR-0245). Such a device holds no Host capability, so it has no
 * projects or sessions to reach files through; its owner grants it single
 * workspaces instead, and this page lists them and browses one at a time.
 */
export function GrantedWorkspacesPage(props: GrantedWorkspacesPageProps) {
  const { target } = useRuntimeSnapshot()
  const scope = useSyncExternalStore(
    subscribeRuntimeTargetContext,
    getRuntimeTargetScopeKey,
    () => "null"
  )
  // Two Hosts may grant the same id. Remount discovery and transient pages
  // on a Host change, even if the previous request is still resolving.
  return <GrantedWorkspaces key={JSON.stringify([target?.id, scope])} {...props} />
}

function GrantedWorkspaces({ grants, fs, readHistory }: GrantedWorkspacesPageProps) {
  const t = useTranslations("devices.grantedWorkspaces")
  const { status, workspaces, error, refresh: ask } = useGrantedWorkspaces(grants)
  // A failure is shown from `error`.
  const refresh = useCallback(() => void ask().catch(() => undefined), [ask])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)

  // A grant revoked on the Host disappears from the list on refresh, and the
  // browser for it goes with it. A single grant opens directly.
  const selected =
    workspaces?.find((workspace) => workspace.workspaceId === selectedId) ??
    (workspaces?.length === 1 ? workspaces[0] : null)

  const [historyId, setHistoryId] = useState<string | null>(null)
  const activeId = selected?.workspaceId
  const hasHistory = selected?.capabilities.includes("sessions.read")
  const hasFiles = selected?.capabilities.some(
    (cap) => cap === "files.read" || cap === "files.write"
  )
  const showHistory = hasHistory && (!hasFiles || historyId === activeId)

  useEffect(() => {
    if (!showHistory) return
    // Restricted devices do not subscribe to the Host's event stream.
    // Reconcile discovery on return and while history remains in view.
    const check = () => {
      if (!document.hidden) refresh()
    }
    const timer = window.setInterval(check, 30_000)
    window.addEventListener("focus", check)
    document.addEventListener("visibilitychange", check)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener("focus", check)
      document.removeEventListener("visibilitychange", check)
    }
  }, [showHistory, refresh])
  const reportDirty = useCallback(
    (next: boolean) => {
      setDirty(next)
      // Remember the automatically opened grant when it gains an edit. A list
      // refresh may add another grant while this file is still open.
      if (next && activeId) setSelectedId(activeId)
    },
    [activeId]
  )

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
      {status === "error" && (
        <div className="space-y-2" data-testid="granted-workspaces-error">
          <p className="text-sm text-destructive">{t("loadError", { error: error ?? "" })}</p>
          <Button size="sm" variant="outline" onClick={refresh}>
            {t("retry")}
          </Button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:flex-row">
        {status === "idle" || (status === "ready" && workspaces === null) ? (
          <div className="max-w-prose space-y-1" data-testid="granted-workspaces-not-restricted">
            <h2 className="text-sm font-medium">{t("notRestrictedTitle")}</h2>
            <p className="text-sm text-muted-foreground">{t("notRestrictedBody")}</p>
          </div>
        ) : !workspaces ? (
          status === "error" ? null : (
            <p className="text-sm text-muted-foreground">{t("loading")}</p>
          )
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
                        onClick={() => {
                          setSelectedId(workspace.workspaceId)
                          if (!active) setHistoryId(null)
                        }}
                        data-testid={`granted-workspace-${workspace.workspaceId}`}
                      >
                        <span className="truncate text-sm font-medium">
                          {workspace.displayName}
                        </span>
                        <span className="flex flex-wrap gap-1">
                          {workspace.capabilities.map((capability) => (
                            <Badge key={capability} variant="secondary" className="text-[10px]">
                              {capability === "files.read"
                                ? t("capabilities.read")
                                : capability === "sessions.read"
                                  ? t("capabilities.history")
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
                <>
                  {hasHistory && hasFiles && (
                    <div className="mb-3 flex gap-1">
                      <Button
                        size="sm"
                        variant={showHistory ? "outline" : "secondary"}
                        aria-pressed={!showHistory}
                        onClick={() => setHistoryId(null)}
                      >
                        {t("files")}
                      </Button>
                      <Button
                        size="sm"
                        variant={showHistory ? "secondary" : "outline"}
                        aria-pressed={showHistory}
                        disabled={dirty}
                        title={dirty ? t("unsavedSwitch") : undefined}
                        onClick={() => setHistoryId(selected.workspaceId)}
                      >
                        {t("history.title")}
                      </Button>
                    </div>
                  )}
                  {showHistory ? (
                    status !== "error" && (
                      <GrantedWorkspaceHistory
                        key={selected.workspaceId}
                        workspaceId={selected.workspaceId}
                        read={readHistory}
                      />
                    )
                  ) : (
                    <GrantedWorkspaceBrowser
                      key={selected.workspaceId}
                      workspace={selected}
                      fs={fs}
                      onDirtyChange={reportDirty}
                    />
                  )}
                </>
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
