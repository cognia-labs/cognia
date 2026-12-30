"use client"

// Update dialog — surfaces the marketplace updater's `checkForUpdatesDetailed`
// output and lets the user apply singletons or batch-update everything.
// Reads from the lazy-loaded updater singleton so this dialog can mount
// inside a panel that doesn't always need the updater module.

import { useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { DownloadIcon, RefreshCcwIcon } from "lucide-react"
import { Surface } from "@/components/surface/surface"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import { describePrograms, type UnmetProgram } from "@/lib/plugin/cli-tools/binary-status"
import type {
  ApprovedUpdateScopeReview,
  PluginUpdater,
  UpdateInfo,
  UpdateScopeReview,
  UpdateCheckReport,
} from "@/lib/plugin/lifecycle/updater"

type UpdaterClient = Pick<
  PluginUpdater,
  "checkForUpdatesDetailed" | "installUpdate" | "cancelUpdate" | "onProgress"
>

let clientOverride: UpdaterClient | null = null

async function loadUpdaterClient(): Promise<UpdaterClient> {
  if (clientOverride) return clientOverride
  const { loadPluginUpdaterClient } = await import("@/lib/plugin/lifecycle/updater-client")
  return loadPluginUpdaterClient()
}

export function __resetPluginUpdateClientForTests(client: UpdaterClient | null) {
  clientOverride = client
}

interface Props {
  open: boolean
  onClose: () => void
  /**
   * Scope the check to one plugin (the detail header's Update action). Omit
   * or pass `null` to check every installed plugin (the toolbar).
   */
  pluginId?: string | null
}

export function PluginUpdateDialog(props: Props) {
  const [attempt, setAttempt] = useState(0)
  // Replace the session synchronously so an old row cannot be clicked while
  // the next target (or a manual recheck) is loading.
  if (!props.open) return null
  return (
    <UpdateSession
      key={JSON.stringify([props.pluginId, attempt])}
      {...props}
      refresh={() => setAttempt((n) => n + 1)}
    />
  )
}

function UpdateSession({
  open,
  onClose,
  pluginId = null,
  refresh,
}: Props & { refresh: () => void }) {
  const t = useTranslations("plugins.update")
  const tErrors = useTranslations("plugins.errors")
  const [updates, setUpdates] = useState<UpdateInfo[]>([])
  const [progress, setProgress] = useState<Record<string, number>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [report, setReport] = useState<UpdateCheckReport | null>(null)
  const [restartIds, setRestartIds] = useState<string[]>([])
  const [needs, setNeeds] = useState<Array<{ id: string; programs: UnmetProgram[] }>>([])
  const locale = useLocale()
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [pendingReviews, setPendingReviews] = useState<Record<string, UpdateScopeReview>>({})
  const [checkError, setCheckError] = useState<string | null>(null)
  const active = useRef<UpdaterClient | null>(null)
  const refreshing = !report && !checkError
  const close = useEffectEvent(onClose)

  useLayoutEffect(() => {
    const owner = capturePluginRuntimeOwner()
    if (owner.signal.aborted) {
      close()
      return
    }
    let mounted = true
    let unsubscribe: (() => void) | undefined
    const stop = () => {
      mounted = false
      active.current = null
      unsubscribe?.()
      unsubscribe = undefined
      owner.dispose()
    }
    owner.signal.addEventListener(
      "abort",
      () => {
        stop()
        close()
      },
      { once: true }
    )
    void (async () => {
      try {
        const client = await loadUpdaterClient()
        if (!mounted) return
        const result = await client.checkForUpdatesDetailed(pluginId ? [pluginId] : undefined)
        if (!mounted) return
        active.current = client
        setReport(result)
        setUpdates(result.updates.filter((update) => !pluginId || update.pluginId === pluginId))
        unsubscribe = client.onProgress((p) =>
          setProgress((prev) => ({ ...prev, [p.pluginId]: p.progress }))
        )
      } catch (error) {
        if (mounted) {
          setCheckError(error instanceof Error ? error.message : String(error))
        }
      }
    })()
    return stop
  }, [pluginId])

  /** Resolves to false when the user cancelled, which also ends an "Install all". */
  const installOne = async (
    info: UpdateInfo,
    approvedScopeReview?: ApprovedUpdateScopeReview
  ): Promise<boolean> => {
    const client = active.current
    if (!client) return false
    setBusyId(info.pluginId)
    setCancelling(false)
    setErrors((prev) => {
      const next = { ...prev }
      delete next[info.pluginId]
      return next
    })
    if (approvedScopeReview) {
      setPendingReviews((prev) => {
        const next = { ...prev }
        delete next[info.pluginId]
        return next
      })
    }
    try {
      const result = approvedScopeReview
        ? await client.installUpdate(info.pluginId, info.latestVersion, { approvedScopeReview })
        : await client.installUpdate(info.pluginId, info.latestVersion)
      if (!active.current) return false
      if (result.cancelled) return false
      if (result.success) {
        if (result.requiresRestart) setRestartIds((ids) => [...ids, info.pluginId])
        const programs = result.missingPrograms
        if (programs) setNeeds((all) => [...all, { id: info.pluginId, programs }])
        setPendingReviews((prev) => {
          const next = { ...prev }
          delete next[info.pluginId]
          return next
        })
        setUpdates((prev) => prev.filter((u) => u.pluginId !== info.pluginId))
      } else if (result.reviewRequired) {
        setPendingReviews((prev) => ({
          ...prev,
          [info.pluginId]: result.reviewRequired!,
        }))
      } else {
        setErrors((prev) => ({
          ...prev,
          [info.pluginId]: [
            result.error || tErrors("install", { pluginName: info.pluginId }),
            result.rollback &&
              t(result.rollback.succeeded ? "restored" : "recoveryRequired", {
                name: info.pluginId,
              }),
            result.requiresRestart && t("restartRequired", { name: info.pluginId }),
          ]
            .filter(Boolean)
            .join(" "),
        }))
      }
    } catch (error) {
      if (!active.current) return false
      setErrors((prev) => ({
        ...prev,
        [info.pluginId]: error instanceof Error ? error.message : String(error),
      }))
    } finally {
      if (active.current) setBusyId(null)
    }
    return true
  }

  const cancelInstall = (id: string) => {
    if (!active.current) return
    setCancelling(true)
    active.current.cancelUpdate(id)
  }

  const installAll = async () => {
    for (const info of updates) {
      if (!active.current) break
      if (pendingReviews[info.pluginId]) continue
      if (!(await installOne(info))) break
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      {/* `dvh`, not `vh`: on a phone `vh` is the viewport with the browser
          chrome retracted, so a `vh` cap can still run under the toolbar. */}
      <DialogContent className="flex max-h-[85dvh] w-[95vw] max-w-2xl flex-col">
        <DialogHeader className="shrink-0">
          <DialogTitle>{pluginId ? <ScopedTitle pluginId={pluginId} /> : t("title")}</DialogTitle>
          <DialogDescription>
            {pluginId ? t("descriptionSingle") : t("description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Badge variant="secondary" className="text-xs">
            {t("availableCount", { count: updates.length })}
          </Badge>
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            onClick={refresh}
            disabled={refreshing || busyId !== null}
          >
            <RefreshCcwIcon className="size-3.5 mr-1.5" />
            {refreshing ? t("checking") : t("recheck")}
          </Button>
        </div>

        {checkError && (
          <p role="alert" className="text-sm text-destructive">
            {checkError}
          </p>
        )}

        {report && report.failedIds.size > 0 && (
          <p role="alert" className="break-words text-sm text-destructive">
            {t("checkFailed", { plugins: [...report.failedIds].join(", ") })}
          </p>
        )}
        {report && report.missingIds.size > 0 && (
          <p role="status" className="break-words text-sm text-muted-foreground">
            {t("missing", { plugins: [...report.missingIds].join(", ") })}
          </p>
        )}
        {restartIds.map((name) => (
          <p key={name} role="status" className="text-sm">
            {t("restartRequired", { name })}
          </p>
        ))}
        {needs.map(({ id, programs }) => (
          <p key={id} role="status" className="break-words text-sm">
            {t("programsMissing", { name: id, programs: describePrograms(programs, locale) })}
          </p>
        ))}

        {/* A divided list between two hairlines, not a card inside the dialog:
            the dialog is already the frame. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-y">
          <ScrollArea className="flex-1 min-h-0">
            {updates.length === 0 ? (
              report &&
              !report.failedIds.size &&
              !report.missingIds.size &&
              !restartIds.length &&
              !needs.length && (
                <p className="p-4 text-center text-sm text-muted-foreground">
                  {report.checkedIds.size === (report.uncheckableIds?.size ?? 0)
                    ? t("unavailable")
                    : pluginId
                      ? t("upToDateSingle")
                      : t("upToDate")}
                </p>
              )
            ) : (
              <ul className="divide-y">
                {updates.map((info) => (
                  <li key={info.pluginId} className="flex items-center gap-3 px-1 py-3">
                    <div className="flex-1 min-w-0">
                      <UpdateName pluginId={info.pluginId} />
                      <div className="text-xs text-muted-foreground">
                        {t("versionChange", {
                          from: info.currentVersion,
                          to: info.latestVersion,
                        })}
                      </div>
                      {busyId === info.pluginId && (
                        <Progress value={progress[info.pluginId] ?? 0} className="mt-2 h-1.5" />
                      )}
                      {pendingReviews[info.pluginId] && (
                        <Surface
                          role="region"
                          aria-label={t("scopeReview.title")}
                          className="mt-2 space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2.5 text-xs"
                        >
                          <div className="font-medium text-foreground">
                            {t("scopeReview.title")}
                          </div>
                          <p className="text-muted-foreground">{t("scopeReview.description")}</p>
                          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                            {pendingReviews[info.pluginId]!.details.permissions.length > 0 && (
                              <li>
                                {t("scopeReview.permissions", {
                                  items:
                                    pendingReviews[info.pluginId]!.details.permissions.join(", "),
                                })}
                              </li>
                            )}
                            {pendingReviews[info.pluginId]!.details.networkAccess && (
                              <li>{t("scopeReview.networkAccess")}</li>
                            )}
                            {pendingReviews[info.pluginId]!.details.shellCommands.length > 0 && (
                              <li>
                                {t("scopeReview.shellCommands", {
                                  items:
                                    pendingReviews[info.pluginId]!.details.shellCommands.join(", "),
                                })}
                              </li>
                            )}
                            {pendingReviews[info.pluginId]!.details.readPaths.length > 0 && (
                              <li>
                                {t("scopeReview.readPaths", {
                                  items:
                                    pendingReviews[info.pluginId]!.details.readPaths.join(", "),
                                })}
                              </li>
                            )}
                            {pendingReviews[info.pluginId]!.details.writePaths.length > 0 && (
                              <li>
                                {t("scopeReview.writePaths", {
                                  items:
                                    pendingReviews[info.pluginId]!.details.writePaths.join(", "),
                                })}
                              </li>
                            )}
                            {pendingReviews[info.pluginId]!.details.wasmPreopens.length > 0 && (
                              <li>
                                {t("scopeReview.wasmPreopens", {
                                  items:
                                    pendingReviews[info.pluginId]!.details.wasmPreopens.join(", "),
                                })}
                              </li>
                            )}
                          </ul>
                          <div className="flex items-center gap-2 pt-1">
                            <Button
                              size="sm"
                              onClick={() =>
                                void installOne(info, {
                                  approvalKey: pendingReviews[info.pluginId]!.approvalKey,
                                })
                              }
                              disabled={busyId !== null}
                            >
                              {t("scopeReview.approveAndInstall")}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setPendingReviews((prev) => {
                                  const next = { ...prev }
                                  delete next[info.pluginId]
                                  return next
                                })
                              }
                              disabled={busyId !== null}
                            >
                              {t("scopeReview.cancel")}
                            </Button>
                          </div>
                        </Surface>
                      )}
                      {errors[info.pluginId] && (
                        <p role="alert" className="mt-2 text-sm text-destructive">
                          {errors[info.pluginId]}
                        </p>
                      )}
                    </div>
                    {busyId === info.pluginId && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void cancelInstall(info.pluginId)}
                        disabled={cancelling}
                      >
                        {cancelling ? t("cancelling") : t("cancel")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void installOne(info)}
                      disabled={busyId !== null || Boolean(pendingReviews[info.pluginId])}
                    >
                      <DownloadIcon className="size-3.5 mr-1.5" />
                      {t("install")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </ScrollArea>
        </div>

        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={onClose}>
            {t("close")}
          </Button>
          <Button
            onClick={() => void installAll()}
            disabled={refreshing || updates.length === 0 || busyId !== null}
          >
            {t("installAll")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The plugin's own (localized) name; the id only when the runtime has no manifest for it. */
function UpdateName({ pluginId }: { pluginId: string }) {
  const name = usePluginDisplayName(pluginId)
  return (
    <div className="truncate text-sm font-medium" title={pluginId}>
      {name}
    </div>
  )
}

function ScopedTitle({ pluginId }: { pluginId: string }) {
  const t = useTranslations("plugins.update")
  const name = usePluginDisplayName(pluginId)
  return <>{t("titleSingle", { name })}</>
}
