"use client"

/**
 * Attention Radar panel, which the radar module puts in the pet console's
 * Extensions tab (`pet.console.tab`, through `./pet-console-tab`). Shows the latest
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
import { getLatestRadarReport, getRadarReport, listAllRadarReports } from "@/lib/db/radar-reports"
import { RadarSource, RadarSuggestions } from "./radar-suggestions"
import { RadarReportSkeleton } from "./radar-report-skeleton"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import { resolveRadarCron, syncRadarCronToScheduler } from "@/lib/radar/radar-cron-bridge"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { captureDatabaseScope, getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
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
  const [saving, setSaving] = useState(false)
  const runAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const dbEpoch = useActiveDatabaseEpoch()
  const [reportId, setReportId] = useState("")
  const reportsResult = useLiveQuery(
    async () => ({ epoch: dbEpoch, rows: await listAllRadarReports() }),
    [dbEpoch]
  )
  const reports = reportsResult && reportsResult.epoch === dbEpoch ? reportsResult.rows : undefined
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
      void (async () => {
        try {
          const row = await getSettings()
          if (!mountedRef.current || seq !== loadSeq || !scope.isActive()) return
          setSettings(row?.attentionRadar ?? DEFAULT_RADAR_SETTINGS)
        } catch {
          // Best-effort — keep defaults.
        }
      })()
    }
    reloadSettings()
    const stopDbWatch = onActiveDatabaseChange(() => {
      runAbortRef.current?.abort()
      runAbortRef.current = null
      setBusy(false)
      setSaving(false)
      setReportId("")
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
        const r = await runRadarReport({
          force: true,
          ...(fresh ? { fresh: true } : {}),
          signal: controller.signal,
        })
        if (!mountedRef.current || !scope.isActive() || controller.signal.aborted) return
        toast.success(r ? t("toast.generated") : t("toast.skipped"))
      } catch (err) {
        if (
          !mountedRef.current ||
          !scope.isActive() ||
          isExpectedRadarCancellation(err, controller.signal)
        ) {
          return
        }
        if (err instanceof NoRadarModelError) toast.error(t("toast.noModel"))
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

  const onSaveSettings = useCallback(async () => {
    const scope = captureDatabaseScope()
    setSaving(true)
    try {
      if (
        settings.enabled &&
        settings.schedule?.mode === "custom" &&
        resolveRadarCron(settings.schedule) === null
      ) {
        toast.error(
          t("settings.scheduleInvalidCron", { expression: settings.schedule.customCron ?? "" })
        )
        return
      }
      const settingsScope = { db: getDb(), assertActive: () => scope.assertActive() }
      await saveSettings({ attentionRadar: settings }, { scope: settingsScope })
      if (!mountedRef.current || !scope.isActive()) return
      const action = await syncRadarCronToScheduler(settings.schedule, settings.enabled, scope)
      if (!mountedRef.current || !scope.isActive()) return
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
  }, [settings, t])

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
              disabled={reports === undefined}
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
                  {reports?.map((row) => (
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
              disabled={saving}
              aria-label={t("settings.scheduleSaveAria")}
              data-testid="radar-settings-save"
            >
              {saving ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
              {t("settings.save")}
            </Button>
          }
        >
          <FieldGroup>
            <Field orientation="responsive">
              <FieldContent>
                <FieldLabel htmlFor="radar-enabled">{t("settings.enabled")}</FieldLabel>
                <FieldDescription>{t("settings.enabledDesc")}</FieldDescription>
              </FieldContent>
              <Switch
                id="radar-enabled"
                checked={settings.enabled}
                onCheckedChange={(enabled) => setSettings({ ...settings, enabled })}
              />
            </Field>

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

            <Field orientation="responsive">
              <FieldLabel htmlFor="radar-interval-days">{t("settings.intervalDays")}</FieldLabel>
              <Input
                id="radar-interval-days"
                type="number"
                min={1}
                value={settings.intervalDays}
                onChange={(e) =>
                  setSettings({ ...settings, intervalDays: Number(e.target.value) || 1 })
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
                    ...(nextMode === "daily" && settings.intervalDays > 1
                      ? { intervalDays: 1 }
                      : {}),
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
                <FieldLabel>{t("settings.personalSourcesLabel")}</FieldLabel>
                <FieldDescription>{t("settings.personalSourcesDesc")}</FieldDescription>
              </FieldContent>
              <Button asChild size="sm" variant="outline">
                <Link
                  href="/settings?section=connections&connectionsTab=sources"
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
