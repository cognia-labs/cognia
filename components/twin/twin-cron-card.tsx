"use client"

/**
 * Per-twin cron card for the Settings tab (M5).
 *
 * Lets the user configure ingest + distill schedules. Saves write back
 * to the `Twin` row via `updateTwin`, then reconcile the scheduler's
 * tasks table via `syncTwinCronToScheduler`. The describe-cron helper
 * surfaces a human-readable preview of each expression so users don't
 * have to interpret cron syntax themselves.
 */

import { useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { captureDatabaseScope } from "@/lib/db/schema"
import { getTwin, updateTwin } from "@/lib/db/twins"
import { describeCronExpression, validateCronExpression } from "@/lib/scheduler/cron-parser"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { syncTwinCronToScheduler, CRON_PRESETS } from "@/lib/twin/cron/cron-bridge"
import type { ScheduledTask } from "@/types/scheduler"
import type { Twin, TwinCronSettings } from "@cognia/plugin-contract/types/twin/index"

const DEFAULTS: TwinCronSettings = {
  enabled: false,
  ingestSchedule: "",
  distillSchedule: "",
}

export function TwinCronCard({ twinId }: { twinId: string }) {
  const epoch = useActiveDatabaseEpoch()
  return <TwinCronForm key={`${epoch}:${twinId}`} twinId={twinId} />
}

function TwinCronForm({ twinId }: { twinId: string }) {
  const [scope] = useState(captureDatabaseScope)
  const t = useTranslations("twin.cron")
  const tScheduler = useTranslations("scheduler")
  const tCron = useTranslations("scheduler.cronDescribe")
  const live = useLiveQuery(() => getTwin(twinId), [twinId], undefined)
  const [edit, setEdit] = useState<{ row: Twin; cron: TwinCronSettings } | null>(null)
  const draft = edit?.cron ?? live?.cron ?? DEFAULTS
  const [saving, setSaving] = useState(false)
  const disabled = !live || saving
  const [savedAt, setSavedAt] = useState<number | null>(null)
  // Track last- and next-trigger times for each side by reading the
  // scheduler row liveQuery — keeps the card in sync without polling.
  const ingestTask = useLiveQuery(() => schedulerDb.getTask(`twin::${twinId}::ingest`), [twinId])
  const distillTask = useLiveQuery(() => schedulerDb.getTask(`twin::${twinId}::distill`), [twinId])

  const update = (cron: TwinCronSettings) => {
    if (!live) return
    setSavedAt(null)
    setEdit({ row: edit?.row ?? live, cron })
  }

  const ingestPreview = useMemo(
    () => describeOrFallback(draft.ingestSchedule, tCron),
    [draft.ingestSchedule, tCron]
  )
  const distillPreview = useMemo(
    () => describeOrFallback(draft.distillSchedule, tCron),
    [draft.distillSchedule, tCron]
  )

  const handleSave = async () => {
    if (!live || !scope.isActive()) return
    const { createdAt, updatedAt } = edit?.row ?? live
    setSaving(true)
    setSavedAt(null)
    try {
      const saved = await updateTwin(twinId, { cron: draft }, { createdAt, updatedAt })
      if (!scope.isActive()) return
      setEdit(null)
      if (!saved) {
        toast.error(tScheduler("updateTaskFailed"))
        return
      }
      const result = await syncTwinCronToScheduler(twinId, draft)
      if (!scope.isActive()) return
      if (result.invalidExpressions.length > 0) {
        toast.error(t("invalidExpressions", { items: result.invalidExpressions.join("; ") }))
        return
      }
      toast.success(t("saved"))
      setSavedAt(Date.now())
    } catch {
      if (scope.isActive()) toast.error(tScheduler("updateTaskFailed"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="@container/twin-cron flex flex-col gap-3 p-4" data-testid="twin-cron-card">
      <header className="flex items-center justify-between">
        <h3 className="text-sm font-medium">{t("title")}</h3>
        {savedAt ? (
          <span className="text-muted-foreground text-xs">
            {t("savedAt", { when: new Date(savedAt).toLocaleTimeString() })}
          </span>
        ) : null}
      </header>
      <p className="text-muted-foreground text-xs">{t("description")}</p>

      <div className="flex items-center gap-3">
        <Switch
          id={`twin-cron-enabled-${twinId}`}
          checked={draft.enabled}
          disabled={disabled}
          onCheckedChange={(v) => update({ ...draft, enabled: v })}
          data-testid="twin-cron-enabled"
        />
        <Label htmlFor={`twin-cron-enabled-${twinId}`} className="text-sm">
          {t("enabledLabel")}
        </Label>
      </div>

      <CronField
        label={t("ingestLabel")}
        value={draft.ingestSchedule}
        onChange={(v) => update({ ...draft, ingestSchedule: v })}
        preview={ingestPreview}
        disabled={disabled || !draft.enabled}
        testid="twin-cron-ingest"
      />
      <CronTriggerInfo task={ingestTask} testid="twin-cron-ingest-info" />
      <CronField
        label={t("distillLabel")}
        value={draft.distillSchedule}
        onChange={(v) => update({ ...draft, distillSchedule: v })}
        preview={distillPreview}
        disabled={disabled || !draft.enabled}
        testid="twin-cron-distill"
      />
      <CronTriggerInfo task={distillTask} testid="twin-cron-distill-info" />

      <div className="flex justify-end">
        <Button
          size="sm"
          onClick={() => void handleSave()}
          disabled={disabled}
          data-testid="twin-cron-save"
        >
          {saving ? t("busy") : t("save")}
        </Button>
      </div>
    </Card>
  )
}

interface CronFieldProps {
  label: string
  value: string
  onChange: (next: string) => void
  preview: string
  disabled: boolean
  testid: string
}

function CronField({ label, value, onChange, preview, disabled, testid }: CronFieldProps) {
  const t = useTranslations("twin.cron")
  return (
    <div className="grid gap-1">
      <Label htmlFor={testid}>{label}</Label>
      <div className="flex flex-col gap-2 @sm/twin-cron:flex-row">
        <Input
          id={testid}
          data-testid={testid}
          className="font-mono"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t("placeholder")}
          disabled={disabled}
        />
        <Select
          // Always treat as "empty" so the dropdown stays a one-shot picker;
          // selecting a preset writes the cron string back via onChange.
          value=""
          onValueChange={(next) => {
            if (next) onChange(next)
          }}
          disabled={disabled}
        >
          <SelectTrigger
            aria-label={t("presetAria", { label })}
            className="w-full min-w-0 shrink-0 @sm/twin-cron:w-[12rem]"
            data-testid={`${testid}-preset`}
          >
            <SelectValue placeholder={t("presetHint")} />
          </SelectTrigger>
          <SelectContent>
            {CRON_PRESETS.map((p) => (
              <SelectItem key={p.value} value={p.value}>
                {p.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className="text-muted-foreground text-xs">{preview}</p>
    </div>
  )
}

/**
 * Best-effort human description. Empty / invalid expressions land on
 * obvious placeholder text so the user sees feedback as they type.
 */
function describeOrFallback(
  expression: string,
  describe: Parameters<typeof describeCronExpression>[1]
): string {
  const trimmed = expression.trim()
  if (!trimmed) return "(disabled)"
  if (!validateCronExpression(trimmed).valid) return `⚠ ${trimmed} — invalid`
  return describeCronExpression(trimmed, describe)
}

interface CronTriggerInfoProps {
  task: ScheduledTask | null | undefined
  testid: string
}

/**
 * One-line trigger status — surfaces `lastRunAt` / `nextRunAt` from the
 * scheduler row so users can confirm their cron is actually firing.
 * Renders nothing when no task row exists (the schedule was deleted /
 * never created).
 */
function CronTriggerInfo({ task, testid }: CronTriggerInfoProps) {
  const t = useTranslations("twin.cron")
  if (!task) return null
  const fmt = (date: Date | undefined | null): string => {
    if (!date) return t("never")
    const d = date instanceof Date ? date : new Date(date)
    if (!Number.isFinite(d.getTime())) return t("never")
    return d.toLocaleString()
  }
  return (
    <p className="text-muted-foreground text-xs" data-testid={testid}>
      {t("lastTriggered", { when: fmt(task.lastRunAt) })}
      {" · "}
      {t("nextTrigger", { when: fmt(task.nextRunAt) })}
    </p>
  )
}
