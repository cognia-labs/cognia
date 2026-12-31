"use client"

/**
 * Attention Radar panel, the body of the radar module's Settings section
 * (`./radar-settings-section`). Shows the latest
 * 7-dimension info-diet report, a "Run now" trigger, and a folded-in config /
 * schedule section (so radar setup lives with the feature rather than needing a
 * separate Settings-nav entry).
 *
 * Dates format in the app's locale (not the OS default `toLocaleString`
 * picked), the history picker is the shared `Select`, and the report's
 * sections are `SettingsBlock`s instead of a private look-alike. The report
 * query answers `null` for "no report", so `undefined` can mean "loading" and
 * the empty state no longer flashes before a report that exists.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { Loader2Icon, SparklesIcon } from "lucide-react"
import { toast } from "sonner"
import { Surface } from "@/components/surface/surface"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription } from "@/components/ui/empty"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  getLatestRadarReport,
  getRadarReport,
  listRadarReportHistory,
  type RadarReportHistory,
} from "@/lib/db/radar-reports"
import { RadarCoverageNotice } from "./radar-coverage"
import { RadarNewsPreview } from "./radar-news-preview"
import { RadarScheduleStatus } from "./radar-schedule-status"
import { RadarSource, RadarSuggestions } from "./radar-suggestions"
import { RadarReportSkeleton } from "./radar-report-skeleton"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import { saveRadarSettings } from "@/lib/radar/radar-cron-bridge"
import { applyRadarEdit, radarSettingsEdit } from "@/lib/radar/settings-edit"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { captureDatabaseScope, onActiveDatabaseChange } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { connectionsHref } from "@/lib/settings/deep-link"
import {
  DEFAULT_RADAR_SETTINGS,
  type RadarExternalSourceId,
  type RadarReport,
  type RadarScheduleMode,
  type RadarSettings,
} from "@cognia/plugin-contract/types/radar/index"

const RADAR_EXTERNAL_SOURCE_IDS: readonly RadarExternalSourceId[] = [
  "lark",
  "gmail",
  "google-calendar",
  "outlook",
]

/** Radix `Select` reserves "" for "no value", so "latest" needs a real id. */
const LATEST_REPORT = "__latest__"
const HISTORY_PAGE = 20

function isExpectedRadarCancellation(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  const code = (err as { code?: string } | null)?.code
  if (code === "radar_account_changed" || code === "database_scope_changed") return true
  return (err as { name?: string } | null)?.name === "AbortError"
}

export function RadarPanel() {
  const t = useTranslations("radar")
  const locale = useLocale()
  const dateTimeFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  })
  const [busy, setBusy] = useState(false)
  const [settings, setSettings] = useState<RadarSettings>(DEFAULT_RADAR_SETTINGS)
  /** The settings the edits here started from; until they are read, there is nothing to edit. */
  const [stored, setStored] = useState<RadarSettings | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const loadSettingsRef = useRef<() => void>(() => undefined)
  const [saving, setSaving] = useState(false)
  const runAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const dbEpoch = useActiveDatabaseEpoch()
  const [reportId, setReportId] = useState("")
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE)
  const historyResult = useLiveQuery<RadarReportHistory & { epoch: number }>(
    async () => ({ epoch: dbEpoch, ...(await listRadarReportHistory(historyLimit)) }),
    [dbEpoch, historyLimit]
  )
  const history = historyResult && historyResult.epoch === dbEpoch ? historyResult : undefined
  const reportResult = useLiveQuery<{
    epoch: number
    reportId: string
    row: RadarReport | null
  }>(
    async () => ({
      epoch: dbEpoch,
      reportId,
      row: (reportId ? await getRadarReport(reportId) : await getLatestRadarReport("self")) ?? null,
    }),
    [reportId, dbEpoch]
  )
  const report =
    reportResult && reportResult.epoch === dbEpoch && reportResult.reportId === reportId
      ? reportResult.row
      : undefined

  useEffect(() => {
    mountedRef.current = true
    let loadSeq = 0
    const reloadSettings = () => {
      const seq = ++loadSeq
      const scope = captureDatabaseScope()
      const isCurrent = () => mountedRef.current && seq === loadSeq && scope.isActive()
      setStored(null)
      setLoadFailed(false)
      void (async () => {
        try {
          const radar = (await getSettings())?.attentionRadar ?? DEFAULT_RADAR_SETTINGS
          if (!isCurrent()) return
          setSettings(radar)
          setStored(radar)
        } catch {
          if (isCurrent()) setLoadFailed(true)
        }
      })()
    }
    loadSettingsRef.current = reloadSettings
    reloadSettings()
    const stopDbWatch = onActiveDatabaseChange(() => {
      runAbortRef.current?.abort()
      runAbortRef.current = null
      setBusy(false)
      setSaving(false)
      setReportId("")
      setHistoryLimit(HISTORY_PAGE)
      setSettings(DEFAULT_RADAR_SETTINGS)
      reloadSettings()
    })
    return () => {
      mountedRef.current = false
      loadSeq += 1
      stopDbWatch()
      runAbortRef.current?.abort()
      runAbortRef.current = null
    }
  }, [])

  const onRun = useCallback(
    async (fresh = false) => {
      runAbortRef.current?.abort()
      const controller = new AbortController()
      runAbortRef.current = controller
      const scope = captureDatabaseScope()
      setBusy(true)
      try {
        const outcome = await runRadarReport({
          trigger: "manual",
          credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          ...(fresh ? { fresh: true } : {}),
          signal: controller.signal,
        })
        if (!mountedRef.current || !scope.isActive() || controller.signal.aborted) return
        if (outcome.status === "saved") toast.success(t("toast.generated"))
        else toast.warning(t("toast.skipped", { reason: t(`skip.${outcome.reason}`) }))
      } catch (err) {
        if (
          !mountedRef.current ||
          !scope.isActive() ||
          isExpectedRadarCancellation(err, controller.signal)
        ) {
          return
        }
        if (err instanceof NoRadarModelError)
          toast.error(t(err.refusal === "data-policy" ? "toast.modelBarred" : "toast.noModel"))
        else
          toast.error(
            t("toast.failed", { message: err instanceof Error ? err.message : String(err) })
          )
      } finally {
        if (runAbortRef.current === controller) {
          runAbortRef.current = null
          if (mountedRef.current && scope.isActive()) {
            setBusy(false)
          }
        }
      }
    },
    [t]
  )

  const onSaveSettings = async () => {
    if (!stored) return
    const scope = captureDatabaseScope()
    setSaving(true)
    try {
      const action = await saveRadarSettings(radarSettingsEdit(stored, settings), scope, {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      if (!mountedRef.current || !scope.isActive()) return
      if (action.action !== "invalid") {
        setStored(action.settings)
        // With what was changed elsewhere, and what was changed here meanwhile.
        setSettings((now) => applyRadarEdit(action.settings, radarSettingsEdit(settings, now)))
      }
      if (action.action === "invalid") {
        toast.error(
          t("settings.scheduleInvalidCron", { expression: action.invalidExpression ?? "" })
        )
      } else if (action.action === "deleted") {
        toast.success(t("settings.scheduleCleared"))
      } else if (action.action === "created" || action.action === "updated") {
        toast.success(t(`settings.scheduleAction.${action.action}`))
      } else {
        toast.success(t("settings.saved"))
      }
    } catch (err) {
      if (!mountedRef.current || !scope.isActive() || isExpectedRadarCancellation(err)) return
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && scope.isActive()) {
        setSaving(false)
      }
    }
  }

  const scheduleMode = settings.schedule?.mode ?? "off"

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <SparklesIcon className="h-4 w-4" />
          {t("panel.title")}
        </h2>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void onRun(true)}
            aria-label={t("panel.forceRunAria")}
            data-testid="radar-force-regenerate"
          >
            {t("panel.forceRun")}
          </Button>
          <Button
            size="sm"
            onClick={() => void onRun(false)}
            disabled={busy}
            aria-label={t("panel.runAria")}
          >
            {busy ? <Loader2Icon className="h-3.5 w-3.5 animate-spin" /> : t("panel.run")}
          </Button>
        </div>
      </div>

      <SettingsStack>
        <SettingsBlock title={t("panel.title")} headingLevel={3}>
          <div className="flex flex-col gap-1.5">
            <label id="radar-history-label" className="text-sm" htmlFor="radar-history">
              {t("decisions.history")}
            </label>
            <Select
              value={reportId || LATEST_REPORT}
              onValueChange={(value) => setReportId(value === LATEST_REPORT ? "" : value)}
              disabled={history === undefined}
            >
              <SelectTrigger
                id="radar-history"
                size="sm"
                aria-labelledby="radar-history-label"
                className="w-full @md/settings-stack:w-80"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value={LATEST_REPORT}>{t("decisions.latest")}</SelectItem>
                  {history?.rows.map((row) => (
                    <SelectItem key={row.id} value={row.id}>
                      {t("decisions.historyOption", {
                        date: dateTimeFormat.format(row.generatedAt),
                        verdict: row.verdict,
                      })}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            {history && history.total > history.rows.length ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>
                  {t("decisions.historyShown", {
                    shown: history.rows.length,
                    total: history.total,
                  })}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setHistoryLimit((limit) => limit + HISTORY_PAGE)}
                >
                  {t("decisions.historyMore")}
                </Button>
              </div>
            ) : null}
          </div>
          {report === undefined ? (
            <RadarReportSkeleton testId="radar-report-loading" count={3} />
          ) : report ? (
            <RadarReportView report={report} t={t} />
          ) : (
            <Empty className="py-8">
              <EmptyDescription>{t("panel.empty")}</EmptyDescription>
            </Empty>
          )}
        </SettingsBlock>

        <SettingsBlock
          title={t("settings.enabled")}
          description={t("settings.enabledDesc")}
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => void onSaveSettings()}
              disabled={saving || !stored}
              aria-label={t("settings.scheduleSaveAria")}
              data-testid="radar-settings-save"
            >
              {saving ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
              {t("settings.save")}
            </Button>
          }
        >
          {loadFailed ? (
            <Alert variant="destructive" data-testid="radar-settings-unread">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{t("settings.loadFailed")}</span>
                <Button size="xs" variant="outline" onClick={() => loadSettingsRef.current()}>
                  {t("settings.loadRetry")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <FieldSet disabled={!stored}>
            <FieldGroup>
              <Field orientation="responsive">
                <FieldContent>
                  <FieldLabel htmlFor="radar-enabled">{t("settings.enabled")}</FieldLabel>
                  <FieldDescription>{t("settings.enabledDesc")}</FieldDescription>
                </FieldContent>
                <Switch
                  id="radar-enabled"
                  checked={settings.enabled}
                  onCheckedChange={(enabled) =>
                    setSettings({
                      ...settings,
                      enabled,
                      // On without a schedule would make no report at all.
                      ...(enabled && scheduleMode === "off"
                        ? { schedule: { ...settings.schedule, mode: "daily" } }
                        : {}),
                    })
                  }
                />
              </Field>

              <RadarScheduleStatus epoch={dbEpoch} />

              <Field orientation="responsive">
                <FieldLabel htmlFor="radar-window-days">{t("settings.windowDays")}</FieldLabel>
                <Input
                  id="radar-window-days"
                  type="number"
                  min={1}
                  value={settings.windowDays}
                  onChange={(e) =>
                    setSettings({ ...settings, windowDays: Number(e.target.value) || 1 })
                  }
                  className="w-full @md/field-group:w-52"
                />
              </Field>

              <Field>
                <FieldTitle id="radar-schedule-mode-label">
                  {t("settings.scheduleModeLabel")}
                </FieldTitle>
                <ToggleGroup
                  type="single"
                  value={scheduleMode}
                  variant="outline"
                  size="sm"
                  className="flex-wrap justify-start"
                  aria-labelledby="radar-schedule-mode-label"
                  onValueChange={(mode) => {
                    if (!mode) return
                    const nextMode = mode as RadarScheduleMode
                    setSettings({
                      ...settings,
                      schedule: { ...settings.schedule, mode: nextMode },
                    })
                  }}
                >
                  {(["off", "daily", "weekly", "custom"] as RadarScheduleMode[]).map((mode) => (
                    <ToggleGroupItem key={mode} value={mode}>
                      {t(`settings.scheduleMode.${mode}`)}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </Field>

              {scheduleMode === "custom" ? (
                <Field>
                  <FieldLabel htmlFor="radar-custom-cron">
                    {t("settings.scheduleCustomCronLabel")}
                  </FieldLabel>
                  <Input
                    id="radar-custom-cron"
                    value={settings.schedule?.customCron ?? ""}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        schedule: {
                          mode: "custom",
                          ...settings.schedule,
                          customCron: e.target.value,
                        },
                      })
                    }
                    placeholder="0 9 * * *"
                    className="font-mono"
                  />
                </Field>
              ) : null}

              <Field orientation="responsive">
                <FieldContent>
                  <FieldLabel htmlFor="radar-only-when-new">{t("settings.onlyWhenNew")}</FieldLabel>
                  <FieldDescription>{t("settings.onlyWhenNewDesc")}</FieldDescription>
                </FieldContent>
                <Switch
                  id="radar-only-when-new"
                  checked={settings.onlyWhenNew !== false}
                  onCheckedChange={(onlyWhenNew) => setSettings({ ...settings, onlyWhenNew })}
                />
              </Field>
              <Field orientation="responsive">
                <FieldContent>
                  <FieldLabel htmlFor="radar-stop-when-clear">
                    {t("settings.stopWhenClear")}
                  </FieldLabel>
                  <FieldDescription>{t("settings.stopWhenClearDesc")}</FieldDescription>
                </FieldContent>
                <Switch
                  id="radar-stop-when-clear"
                  checked={settings.stopWhenClear === true}
                  onCheckedChange={(stopWhenClear) => setSettings({ ...settings, stopWhenClear })}
                />
              </Field>
              <RadarNewsPreview key={dbEpoch} settings={settings} />

              <Field orientation="responsive">
                <FieldContent>
                  <FieldLabel>{t("settings.personalSourcesLabel")}</FieldLabel>
                  <FieldDescription>{t("settings.personalSourcesDesc")}</FieldDescription>
                </FieldContent>
                <Button asChild size="sm" variant="outline">
                  <Link
                    href={connectionsHref({ tab: "sources" })}
                    data-testid="radar-open-personal-sources"
                  >
                    {t("settings.personalSourcesAction")}
                  </Link>
                </Button>
              </Field>

              <Surface className="space-y-2 rounded-md border bg-muted/20 p-3">
                <p className="text-xs font-medium">{t("settings.externalSourcesTitle")}</p>
                <p className="text-xs text-muted-foreground">{t("settings.externalSourcesDesc")}</p>
                <div className="grid gap-2 pt-1 sm:grid-cols-2">
                  {RADAR_EXTERNAL_SOURCE_IDS.map((sourceId) => {
                    const checked = settings.externalSources?.[sourceId] === true
                    return (
                      <div
                        key={sourceId}
                        className="flex items-center justify-between gap-2 rounded border bg-background px-2.5 py-1.5"
                      >
                        <label
                          htmlFor={`radar-external-source-${sourceId}`}
                          className="text-xs font-medium"
                        >
                          {t(`settings.externalSourceNames.${sourceId}`)}
                        </label>
                        <Switch
                          id={`radar-external-source-${sourceId}`}
                          checked={checked}
                          onCheckedChange={(next) =>
                            setSettings((prev) => ({
                              ...prev,
                              externalSources: {
                                ...prev.externalSources,
                                [sourceId]: next,
                              },
                            }))
                          }
                          data-testid={`radar-external-source-${sourceId}`}
                        />
                      </div>
                    )
                  })}
                </div>
              </Surface>
            </FieldGroup>
          </FieldSet>
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}

function RadarReportView({
  report,
  t,
}: {
  report: RadarReport
  t: ReturnType<typeof useTranslations>
}) {
  const maxHeat = Math.max(1, ...report.heatmap.map((h) => h.count))
  return (
    <div className="flex flex-col gap-3 text-sm">
      <Alert>
        <AlertDescription className="font-medium italic">{report.verdict}</AlertDescription>
      </Alert>
      <RadarCoverageNotice coverage={report.coverage} />

      <ReportSection title={t("section.atAGlance")}>
        <ul className="list-disc space-y-1 pl-4">
          {report.atAGlance.map((h, i) => (
            <li key={i}>{h}</li>
          ))}
        </ul>
      </ReportSection>

      <ReportSection title={t("section.infoDiet")}>
        <p className="text-muted-foreground">{report.infoDiet}</p>
      </ReportSection>
      <ReportSection title={t("section.subconscious")}>
        <p className="text-muted-foreground">{report.subconscious}</p>
      </ReportSection>
      <ReportSection title={t("section.blindSpots")}>
        <p className="text-muted-foreground">{report.blindSpots}</p>
      </ReportSection>

      {report.actions.length > 0 && (
        <ReportSection title={t("section.actions")}>
          <RadarSuggestions report={report} />
        </ReportSection>
      )}

      {report.graveyard.length > 0 && (
        <ReportSection title={t("section.graveyard")}>
          <ul className="space-y-1 text-muted-foreground">
            {report.graveyard.map((g, i) => (
              <li key={i}>
                <p>{g.reason}</p>
                {report.sources?.[g.index] ? (
                  <ul>
                    <RadarSource source={report.sources[g.index]} />
                  </ul>
                ) : (
                  <span>{t("decisions.noEvidence")}</span>
                )}
              </li>
            ))}
          </ul>
        </ReportSection>
      )}

      {report.topicCloud.length > 0 && (
        <ReportSection title={t("section.topics")}>
          <div className="flex flex-wrap gap-1.5">
            {report.topicCloud.map((tp, i) => (
              <Badge key={i} variant="secondary">
                {tp.topic}
              </Badge>
            ))}
          </div>
        </ReportSection>
      )}

      <ReportSection title={t("section.heatmap")}>
        <div className="flex items-end gap-0.5" aria-hidden>
          {report.heatmap.map((h) => (
            <div
              key={h.day}
              title={`${h.day}: ${h.count}`}
              className="w-2 rounded-sm bg-primary/60"
              style={{ height: `${4 + (h.count / maxHeat) * 28}px` }}
            />
          ))}
        </div>
      </ReportSection>

      <p className="text-[11px] text-muted-foreground">
        {t("panel.meta", { count: report.itemCount, days: report.windowDays })}
      </p>
    </div>
  )
}

/**
 * One report section: the flat settings block with a real level-4 heading,
 * nested under the report's own level-3 block.
 */
function ReportSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <SettingsBlock title={title} headingLevel={4} contentClassName="mt-1.5 space-y-1.5">
      {children}
    </SettingsBlock>
  )
}
