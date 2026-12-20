"use client"

import { useTranslations } from "next-intl"
import { ScissorsIcon } from "lucide-react"
import { useSettingsStore } from "@/stores/settings"
import type {
  CompressionSettings,
  CompressionStrategy,
  CompressionTrigger,
} from "@cognia/agent-config-types/compression"
import { DEFAULT_COMPRESSION_SETTINGS } from "@cognia/agent-config-types/compression"
import { SettingsCard } from "../common/settings-section"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import { useSettingDraft } from "@/hooks/settings/use-setting-draft"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

const STRATEGIES: CompressionStrategy[] = ["hybrid", "sliding-window"]
const TRIGGERS: CompressionTrigger[] = ["token-threshold", "message-count", "manual"]

// Reusable rows — defined at module scope (not inside CompactionSettings) so
// React doesn't re-create them as fresh component types on every render. Each
// reads the same scoped translations directly.
function SwitchRow({
  id,
  keyPath,
  checked,
  onChange,
}: {
  id: string
  keyPath: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  const t = useTranslations("settings.compaction")
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="space-y-0.5">
        <Label htmlFor={id}>{t(`${keyPath}.heading`)}</Label>
        <p className="text-sm text-muted-foreground">{t(`${keyPath}.description`)}</p>
      </div>
      <Switch
        id={id}
        aria-label={t(`${keyPath}.label`)}
        checked={checked}
        onCheckedChange={onChange}
      />
    </div>
  )
}

function NumberRow({
  id,
  keyPath,
  value,
  min,
  max,
  suffix,
  onCommit,
}: {
  id: string
  keyPath: string
  value: number
  min: number
  max: number
  suffix?: boolean
  onCommit: (n: number) => void
}) {
  const t = useTranslations("settings.compaction")
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="space-y-0.5">
        <Label htmlFor={id}>{t(`${keyPath}.heading`)}</Label>
        <p className="text-sm text-muted-foreground">{t(`${keyPath}.description`)}</p>
      </div>
      <div className="flex items-center gap-2">
        {/* Commits on blur / Enter (clamped), not per keystroke: `compaction`
            is host-writable, so each save on a paired phone is its own queued
            host update, and typing "70" wrote 7 first whenever 7 was in range. */}
        <ClampedNumberInput
          id={id}
          min={min}
          max={max}
          commitWhileTyping={false}
          className="w-24"
          aria-label={t(`${keyPath}.label`)}
          value={value}
          onCommit={onCommit}
        />
        {suffix && <span className="text-sm text-muted-foreground">{t(`${keyPath}.suffix`)}</span>}
      </div>
    </div>
  )
}

/**
 * Settings → Conversation: context-compaction controls. Wires
 * `AppSettings.compaction` (Partial<CompressionSettings>) end to end; the
 * resolved config flows through `resolveSendOptions` to the engine.
 *
 * The card is split by who reads what (ADR-0268). The rows at the top reach
 * Claude Code too: it compacts its own conversation and takes only the
 * switch, a threshold the person set, the tool-result cap, the compact
 * instructions and the notification. The method and its knobs below drive
 * Cognia's own loop alone. External agents (Codex and the rest) compact by
 * their own rules and take none of it.
 */
export function CompactionSettings() {
  const t = useTranslations("settings.compaction")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)

  const comp = settings?.compaction
  const D = DEFAULT_COMPRESSION_SETTINGS
  const enabled = comp?.enabled !== false
  const threshold = comp?.tokenThreshold ?? D.tokenThreshold
  const keepRecent = comp?.preserveRecentMessages ?? D.preserveRecentMessages
  const focus = comp?.focus ?? ""
  const strategy = comp?.strategy ?? D.strategy
  const trigger = comp?.trigger ?? D.trigger
  const messageCountThreshold = comp?.messageCountThreshold ?? D.messageCountThreshold
  const retainedThreshold = comp?.retainedThreshold ?? D.retainedThreshold
  const maxToolResultTokens = comp?.maxToolResultTokens ?? D.maxToolResultTokens
  const preserveToolCallMetadata = comp?.preserveToolCallMetadata ?? D.preserveToolCallMetadata
  const preserveSystemMessages = comp?.preserveSystemMessages ?? D.preserveSystemMessages
  const useAISummarization = comp?.useAISummarization ?? D.useAISummarization
  const showNotification = comp?.showCompressionNotification ?? D.showCompressionNotification
  const enableUndo = comp?.enableUndo ?? D.enableUndo

  const writeComp = (patch: Partial<CompressionSettings>) =>
    save({ compaction: { ...comp, ...patch } })
  const saveComp = (patch: Partial<CompressionSettings>) => void writeComp(patch)
  // The focus text is saved on blur, not per keystroke (see NumberRow).
  const focusDraft = useSettingDraft(focus, (next) => writeComp({ focus: next }))

  return (
    <SettingsCard
      icon={<ScissorsIcon className="size-5" />}
      title={t("title")}
      description={t("description")}
    >
      <div className="space-y-6">
        <p className="text-sm text-muted-foreground" data-testid="compaction-engines-note">
          {t("engines.description")}
        </p>

        <SwitchRow
          id="compaction-enabled"
          keyPath="enabled"
          checked={enabled}
          onChange={(v) => saveComp({ enabled: v })}
        />

        {enabled && (
          <>
            <NumberRow
              id="compaction-threshold"
              keyPath="threshold"
              value={threshold}
              min={10}
              max={99}
              suffix
              onCommit={(n) => saveComp({ tokenThreshold: n })}
            />

            <NumberRow
              id="compaction-tool-cap"
              keyPath="toolResultCap"
              value={maxToolResultTokens}
              min={0}
              max={5000}
              onCommit={(n) => saveComp({ maxToolResultTokens: n })}
            />

            <SwitchRow
              id="compaction-notify"
              keyPath="notify"
              checked={showNotification}
              onChange={(v) => saveComp({ showCompressionNotification: v })}
            />

            <div className="space-y-2">
              <div className="space-y-0.5">
                <Label htmlFor="compaction-focus">{t("focus.heading")}</Label>
                <p className="text-sm text-muted-foreground">{t("focus.description")}</p>
              </div>
              <Textarea
                id="compaction-focus"
                rows={3}
                aria-label={t("focus.label")}
                placeholder={t("focus.placeholder")}
                value={focusDraft.value}
                onChange={(e) => focusDraft.set(e.target.value)}
                onBlur={focusDraft.commit}
              />
            </div>

            <section
              className="space-y-6 border-t pt-6"
              aria-labelledby="compaction-loop-heading"
              data-testid="compaction-loop-section"
            >
              <div className="space-y-0.5">
                <h4 id="compaction-loop-heading" className="text-sm font-medium">
                  {t("loop.heading")}
                </h4>
                <p className="text-sm text-muted-foreground">{t("loop.description")}</p>
              </div>

              <div className="space-y-2">
                <div className="space-y-0.5">
                  <Label htmlFor="compaction-algorithm">{t("algorithm.heading")}</Label>
                  <p className="text-sm text-muted-foreground">{t("algorithm.description")}</p>
                </div>
                <Select
                  value={strategy}
                  onValueChange={(v) => saveComp({ strategy: v as CompressionStrategy })}
                >
                  <SelectTrigger id="compaction-algorithm" aria-label={t("algorithm.label")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STRATEGIES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {t(`algorithm.options.${s}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <div className="space-y-0.5">
                  <Label htmlFor="compaction-trigger">{t("trigger.heading")}</Label>
                  <p className="text-sm text-muted-foreground">{t("trigger.description")}</p>
                </div>
                <Select
                  value={trigger}
                  onValueChange={(v) => saveComp({ trigger: v as CompressionTrigger })}
                >
                  <SelectTrigger id="compaction-trigger" aria-label={t("trigger.label")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TRIGGERS.map((tr) => (
                      <SelectItem key={tr} value={tr}>
                        {t(`trigger.options.${tr}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {trigger === "message-count" && (
                <NumberRow
                  id="compaction-message-count"
                  keyPath="messageCount"
                  value={messageCountThreshold}
                  min={2}
                  max={500}
                  onCommit={(n) => saveComp({ messageCountThreshold: n })}
                />
              )}

              <NumberRow
                id="compaction-keep-recent"
                keyPath="keepRecent"
                value={keepRecent}
                min={1}
                max={50}
                onCommit={(n) => saveComp({ preserveRecentMessages: n })}
              />

              <NumberRow
                id="compaction-retained"
                keyPath="retained"
                value={retainedThreshold}
                min={10}
                max={90}
                suffix
                onCommit={(n) => saveComp({ retainedThreshold: n })}
              />

              <SwitchRow
                id="compaction-preserve-tool-meta"
                keyPath="preserveToolMeta"
                checked={preserveToolCallMetadata}
                onChange={(v) => saveComp({ preserveToolCallMetadata: v })}
              />

              <SwitchRow
                id="compaction-preserve-system"
                keyPath="preserveSystem"
                checked={preserveSystemMessages}
                onChange={(v) => saveComp({ preserveSystemMessages: v })}
              />

              <SwitchRow
                id="compaction-use-ai"
                keyPath="useAISummarization"
                checked={useAISummarization}
                onChange={(v) => saveComp({ useAISummarization: v })}
              />

              <SwitchRow
                id="compaction-undo"
                keyPath="enableUndo"
                checked={enableUndo}
                onChange={(v) => saveComp({ enableUndo: v })}
              />
            </section>
          </>
        )}
      </div>
    </SettingsCard>
  )
}
