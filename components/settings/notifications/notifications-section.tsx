"use client"

// Notification Center preferences (ADR-0042). Edits the AppSettings
// `notificationPreferences` JSON: OS permission, channel defaults, per-level OS/
// push gates, DND/quiet-hours, per-source mute (the exception model), sound/
// badge, focus-awareness, snooze auto-wake, and retention. Reads/writes through
// the settings store; the routing core consumes these live.

import { useTranslations } from "next-intl"
import { BellIcon, PlayIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { Slider } from "@/components/ui/slider"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { useSettingDraft } from "@/hooks/settings/use-setting-draft"
import { parseHmToMinutes } from "@/lib/appearance/auto-mode"
import { useSettingsStore } from "@/stores/settings"
import { NotificationDeliveryPanel } from "./notification-delivery-panel"
import { useNotificationPermission } from "@/hooks/notifications/use-notification-permission"
import {
  resolvePreferences,
  resolveSoundMode,
  resolveSoundTone,
  withSoundMode,
} from "@/lib/notifications/preferences"
import { previewNotificationSound } from "@/lib/notifications/sound"
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_SOUND_MODES,
  NOTIFICATION_SOUND_TONES,
  NOTIFICATION_SOURCES,
  type NotificationChannel,
  type NotificationLevel,
  type NotificationPreferences,
  type NotificationSoundMode,
  type NotificationSoundTone,
  type NotificationSource,
} from "@/types/notifications"

const DAY_MS = 24 * 60 * 60 * 1000

/** A complete "HH:MM", else `null`: a cleared or half-entered time field. */
const validTimeOfDay = (value: string): string | null =>
  parseHmToMinutes(value) === null ? null : value
const GATED_LEVELS: NotificationLevel[] = ["info", "success", "warning", "error", "critical"]

function LevelSelect({
  value,
  onChange,
  id,
  label,
}: {
  value: NotificationLevel
  onChange: (v: NotificationLevel) => void
  id: string
  label: (lv: NotificationLevel) => string
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as NotificationLevel)}>
      <SelectTrigger id={id} className="w-36">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {GATED_LEVELS.map((lv) => (
          <SelectItem key={lv} value={lv}>
            {label(lv)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function NotificationsSection() {
  const t = useTranslations("settings.notifications")
  const tLevels = useTranslations("notificationCenter.levels")
  const tSources = useTranslations("notificationCenter.sources")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const { state: permState, requesting, request } = useNotificationPermission()

  const prefs = resolvePreferences(settings?.notificationPreferences)

  const write = (patch: Partial<NotificationPreferences>) =>
    save({ notificationPreferences: { ...prefs, ...patch } })
  const update = (patch: Partial<NotificationPreferences>) => {
    void write(patch)
  }

  // Quiet-hours times and the retention sliders are held locally and saved
  // once — a time on blur / Enter, a slider on release. `notificationPreferences`
  // is host-writable and this section opens on a paired phone at /settings, so
  // a save per change queued a host update for every intermediate time and
  // every step a drag crossed. An emptied or half-entered time reverts rather
  // than saving "" (which quiet-hours routing reads as midnight).
  const quietStart = useSettingDraft(
    prefs.quietHours.start,
    (start) => write({ quietHours: { ...prefs.quietHours, start } }),
    { normalize: validTimeOfDay }
  )
  const quietEnd = useSettingDraft(
    prefs.quietHours.end,
    (end) => write({ quietHours: { ...prefs.quietHours, end } }),
    { normalize: validTimeOfDay }
  )
  const retentionDays = useSettingDraft(Math.round(prefs.retentionMaxAgeMs / DAY_MS), (days) =>
    write({ retentionMaxAgeMs: days * DAY_MS })
  )
  const retentionItems = useSettingDraft(prefs.retentionMaxItems, (items) =>
    write({ retentionMaxItems: items })
  )

  const hasChannel = (c: NotificationChannel) => prefs.globalDefaultChannels.includes(c)
  const toggleChannel = (c: NotificationChannel, on: boolean) => {
    const next = new Set(prefs.globalDefaultChannels)
    if (on) next.add(c)
    else next.delete(c)
    next.add("center") // center is always on
    update({ globalDefaultChannels: [...next] })
  }

  const sourceEnabled = (s: NotificationSource) => prefs.perSource[s]?.enabled !== false
  const toggleSource = (s: NotificationSource, on: boolean) => {
    update({ perSource: { ...prefs.perSource, [s]: { ...prefs.perSource[s], enabled: on } } })
  }

  return (
    <div className="space-y-6" data-testid="notifications-settings" data-setting-id="notifications">
      <div className="space-y-1">
        <Label className="flex items-center gap-2">
          <BellIcon className="size-4" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      {/* OS permission */}
      <div className="flex items-start justify-between gap-4 border-t pt-4">
        <div className="space-y-1">
          <Label className="text-sm">{t("osPermissionLabel")}</Label>
          <p className="text-xs text-muted-foreground">
            {permState === "granted"
              ? t("osPermissionGranted")
              : permState === "denied"
                ? t("osPermissionDenied")
                : permState === "unsupported"
                  ? t("osPermissionUnsupported")
                  : t("osPermissionHint")}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={requesting || permState === "granted" || permState === "unsupported"}
          onClick={() => void request()}
        >
          {permState === "granted" ? t("osPermissionEnabled") : t("osPermissionEnable")}
        </Button>
      </div>

      {/* Default channels */}
      <div className="space-y-2 border-t pt-4">
        <Label className="text-sm">{t("channelsLabel")}</Label>
        <p className="text-xs text-muted-foreground">{t("channelsHint")}</p>
        <div className="flex flex-col gap-2 pt-1">
          {(["toast", "os", "push"] as NotificationChannel[]).map((c) => (
            <div key={c} className="flex items-center justify-between">
              <span className="text-sm">{t(`channel.${c}`)}</span>
              <Switch checked={hasChannel(c)} onCheckedChange={(on) => toggleChannel(c, on)} />
            </div>
          ))}
        </div>
      </div>

      {/* Level gates */}
      <div className="space-y-3 border-t pt-4">
        <div className="flex items-center justify-between">
          <Label htmlFor="min-os" className="text-sm">
            {t("minOsLevelLabel")}
          </Label>
          <LevelSelect
            id="min-os"
            value={prefs.minOsLevel}
            label={tLevels}
            onChange={(v) => update({ minOsLevel: v })}
          />
        </div>
        <div className="flex items-center justify-between">
          <Label htmlFor="min-push" className="text-sm">
            {t("minPushLevelLabel")}
          </Label>
          <LevelSelect
            id="min-push"
            value={prefs.minPushLevel}
            label={tLevels}
            onChange={(v) => update({ minPushLevel: v })}
          />
        </div>
      </div>

      {/* Quiet hours / DND */}
      <div className="space-y-3 border-t pt-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label className="text-sm">{t("dndLabel")}</Label>
            <p className="text-xs text-muted-foreground">{t("dndHint")}</p>
          </div>
          <Switch
            checked={prefs.quietHours.enabled}
            onCheckedChange={(on) => update({ quietHours: { ...prefs.quietHours, enabled: on } })}
          />
        </div>
        {prefs.quietHours.enabled && (
          <div className="flex items-center gap-3 text-sm">
            <Input
              type="time"
              aria-label={t("dndStart")}
              value={quietStart.value}
              onChange={(e) => quietStart.set(e.target.value)}
              onBlur={quietStart.commit}
              onKeyDown={quietStart.commitOnEnter}
              className="w-auto"
            />
            <span className="text-muted-foreground">→</span>
            <Input
              type="time"
              aria-label={t("dndEnd")}
              value={quietEnd.value}
              onChange={(e) => quietEnd.set(e.target.value)}
              onBlur={quietEnd.commit}
              onKeyDown={quietEnd.commitOnEnter}
              className="w-auto"
            />
          </div>
        )}
      </div>

      {/* Per-source mute (exception model) */}
      <div className="space-y-2 border-t pt-4">
        <Label className="text-sm">{t("perSourceLabel")}</Label>
        <p className="text-xs text-muted-foreground">{t("perSourceHint")}</p>
        {/* Two columns leave ~110px for a name beside a Switch; today's source
            labels fit, but they are localized and one longer word would start
            truncating the only thing that identifies the row. */}
        <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
          {NOTIFICATION_SOURCES.map((s) => (
            <label
              key={s}
              className="flex cursor-pointer items-center justify-between rounded-md border p-2 text-sm"
            >
              <span className="truncate">{tSources(s)}</span>
              <Switch checked={sourceEnabled(s)} onCheckedChange={(on) => toggleSource(s, on)} />
            </label>
          ))}
        </div>
      </div>

      {/* Sound policy (3-tier mode + tone + preview) */}
      <div
        className="space-y-3 border-t pt-4"
        data-testid="notification-sound-section"
        data-setting-id="notification-sound"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <Label className="text-sm">{t("soundLabel")}</Label>
            <p className="text-xs text-muted-foreground">{t("soundHint")}</p>
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={resolveSoundTone(prefs)}
              disabled={resolveSoundMode(prefs) === "off"}
              onValueChange={(v) => update({ soundTone: v as NotificationSoundTone })}
            >
              <SelectTrigger
                id="notification-sound-tone"
                aria-label={t("soundToneLabel")}
                data-testid="notification-sound-tone"
                className="h-8 w-40 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {NOTIFICATION_SOUND_TONES.map((tone) => (
                  <SelectItem key={tone} value={tone}>
                    {t(`soundTone.${tone}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              data-testid="notification-sound-preview"
              onClick={() => previewNotificationSound(resolveSoundTone(prefs))}
            >
              <PlayIcon className="size-3.5" aria-hidden />
              {t("soundPreview")}
            </Button>
          </div>
        </div>
        <RadioGroup
          value={resolveSoundMode(prefs)}
          onValueChange={(v) => update(withSoundMode(prefs, v as NotificationSoundMode))}
          aria-label={t("soundLabel")}
          className="gap-2"
          data-testid="notification-sound-mode-group"
        >
          {NOTIFICATION_SOUND_MODES.map((mode) => {
            const active = resolveSoundMode(prefs) === mode
            const itemId = `notification-sound-mode-${mode}`
            return (
              <label
                key={mode}
                htmlFor={itemId}
                className={cn(
                  "flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors has-[[data-slot=radio-group-item]:focus-visible]:ring-2 has-[[data-slot=radio-group-item]:focus-visible]:ring-ring",
                  active
                    ? "border-primary bg-accent/50"
                    : "border-border bg-background hover:bg-accent/30"
                )}
              >
                <RadioGroupItem id={itemId} value={mode} data-testid={itemId} className="mt-0.5" />
                <span className="min-w-0 space-y-0.5">
                  <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    <span>{t(`soundMode.${mode}.label`)}</span>
                    {mode === "directed" && (
                      <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {t("soundModeRecommended")}
                      </span>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {t(`soundMode.${mode}.hint`)}
                  </span>
                </span>
              </label>
            )
          })}
        </RadioGroup>
      </div>

      {/* Behaviour toggles */}
      <div className="space-y-3 border-t pt-4">
        {(
          [
            ["badge", prefs.badge, (on: boolean) => update({ badge: on })],
            ["appBadge", prefs.appBadge, (on: boolean) => update({ appBadge: on })],
            [
              "focusAware",
              prefs.connectorFocusAware,
              (on: boolean) => update({ connectorFocusAware: on }),
            ],
            [
              "snoozeAutoWake",
              prefs.snoozeAutoWakeOnActivity,
              (on: boolean) => update({ snoozeAutoWakeOnActivity: on }),
            ],
          ] as const
        ).map(([key, checked, onChange]) => (
          <div key={key} className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Label className="text-sm">{t(`${key}Label`)}</Label>
              <p className="text-xs text-muted-foreground">{t(`${key}Hint`)}</p>
            </div>
            <Switch checked={checked} onCheckedChange={onChange} />
          </div>
        ))}
      </div>

      {/* Retention */}
      <div className="space-y-3 border-t pt-4">
        <div className="flex items-center justify-between">
          <Label className="text-sm">{t("retentionDaysLabel")}</Label>
          <span className="text-sm tabular-nums text-muted-foreground">{retentionDays.value}</span>
        </div>
        <Slider
          min={1}
          max={90}
          step={1}
          aria-label={t("retentionDaysLabel")}
          value={[retentionDays.value]}
          onValueChange={([v]) => retentionDays.set(v ?? 30)}
          onValueCommit={([v]) => retentionDays.commitValue(v ?? 30)}
        />
        <p className="text-xs text-muted-foreground" data-testid="notification-retention-days-hint">
          {t("retentionDaysHint")}
        </p>
        <div className="flex items-center justify-between pt-1">
          <Label className="text-sm">{t("retentionItemsLabel")}</Label>
          <span className="text-sm tabular-nums text-muted-foreground">{retentionItems.value}</span>
        </div>
        <Slider
          min={50}
          max={2000}
          step={50}
          aria-label={t("retentionItemsLabel")}
          value={[retentionItems.value]}
          onValueChange={([v]) => retentionItems.set(v ?? 500)}
          onValueCommit={([v]) => retentionItems.commitValue(v ?? 500)}
        />
      </div>

      {/* External delivery — V2 targets & subscriptions */}
      <div className="border-t pt-4">
        <NotificationDeliveryPanel />
      </div>

      <div className="border-t pt-4">
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void save({ notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFERENCES } })
          }
        >
          <RotateCcwIcon className="mr-2 size-4" />
          {t("resetDefaults")}
        </Button>
      </div>
    </div>
  )
}
