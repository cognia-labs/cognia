"use client"

/**
 * What wakes this Bot up, and which of those are armed.
 *
 * The switch writes through `lib/bot/control-writes`, never Dexie: arming a
 * cron trigger has to reconcile a scheduler row, and a raw
 * `botInstallations.put` here would arm a schedule nothing ever fires. The
 * same facade routes the write to a paired Host when this shell is not the one
 * that runs the Bot, so one switch is correct on a desktop and on a phone.
 *
 * When the write plane cannot act, the switch is rendered and DISABLED with
 * the reason beneath it, not hidden. Hiding it collapses three different
 * answers into one: this Bot has no such trigger, this shell cannot arm it
 * from here, and it is armed already.
 *
 * A disarmed trigger is rendered too. "This Bot has no schedule" and "this Bot
 * has a schedule that is switched off" are different answers, and dropping the
 * row makes them look identical.
 */

import {
  useBotLifecycleActions,
  useBotLifecycleReadiness,
} from "@/hooks/bots/use-bot-lifecycle-actions"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { useBotControlActions, useBotWriteReadiness } from "@/hooks/bots/use-bot-control-writes"
import { BOT_WRITE_COMMANDS } from "@/lib/bot/control-writes"
import type { BotConsoleRow, BotTriggerSummary } from "@/lib/bot/console/bot-rows"
import { cn } from "@/lib/utils"

import { AffectedWorkDialog } from "../affected-work-dialog"
import { BotTriggerIcon, useBotIntervalText, useBotTriggerTitle } from "../bot-visuals"

interface TriggerRowProps {
  trigger: BotTriggerSummary
  title: string
  installation: BotConsoleRow
  canArm: boolean
  busy: boolean
  onArmedChange: (armed: boolean) => void
}

function TriggerRow({
  trigger,
  title,
  canArm,
  busy,
  onArmedChange,
  installation,
}: TriggerRowProps) {
  const t = useTranslations("bots")
  const interval = useBotIntervalText()
  const lifecycle = useBotLifecycleActions()
  const automation = useBotLifecycleReadiness()

  // Only the slots it could listen on. The one it is set to stays visible even
  // when it cannot, so the picker does not show a choice nobody made.
  const slots = installation.requiredSlots.filter(
    (slot) => trigger.inputSlots?.includes(slot.id) || slot.id === trigger.inputCredentialSlot
  )
  const inputBusy = lifecycle.pending.has(`input:${trigger.id}`)

  const detail =
    trigger.everyMs !== undefined
      ? [interval(trigger.everyMs), trigger.detail].filter(Boolean).join(" · ")
      : trigger.detail

  return (
    <li
      className="flex items-start gap-2.5 py-2 first:pt-0 last:pb-0"
      data-testid={`bot-trigger-${trigger.id}`}
      data-armed={trigger.armed ? "true" : "false"}
    >
      <BotTriggerIcon kind={trigger.kind} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-xs font-medium",
              !trigger.armed && "text-muted-foreground"
            )}
          >
            {title}
          </span>
          <Switch
            checked={trigger.armed}
            disabled={!canArm || busy}
            onCheckedChange={onArmedChange}
            aria-label={t("trigger.armAria", { name: title })}
            data-testid={`bot-trigger-switch-${trigger.id}`}
          />
        </div>
        <p className="mt-0.5 break-words text-[11px] leading-snug text-muted-foreground">
          {t(`trigger.kind.${trigger.kind}`)}
          {detail ? ` · ${detail}` : ""}
        </p>
        {trigger.inputSlots && slots.length > 0 ? (
          <label className="mt-1 flex items-center gap-2 text-xs">
            {t("automation.inputSlot")}
            {/* Preserve native change events, including parent form capture listeners. */}
            <NativeSelect
              native
              size="sm"
              wrapperClassName="min-w-0 flex-1"
              className="text-xs"
              aria-label={t("automation.inputSlotAria", { name: title })}
              value={trigger.inputCredentialSlot ?? ""}
              disabled={!automation.canAutomation || inputBusy}
              onChange={(event) =>
                void lifecycle.setInputSlot(installation.id, trigger.id, event.target.value || null)
              }
            >
              <NativeSelectOption value="">{t("automation.inputDefault")}</NativeSelectOption>
              {slots.map((slot) => (
                <NativeSelectOption
                  key={slot.id}
                  value={slot.id}
                  disabled={!trigger.inputSlots?.includes(slot.id)}
                >
                  {slot.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        {trigger.inputProblem ? (
          <p
            className={cn(
              "mt-1 break-words text-[11px] leading-snug",
              trigger.armed ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"
            )}
            data-testid={`bot-trigger-input-problem-${trigger.id}`}
          >
            {t(`trigger.inputProblem.${trigger.inputProblem}`)}
          </p>
        ) : null}
        {trigger.configFallback ? (
          <Badge
            variant="outline"
            className="mt-1 text-[10px]"
            data-testid={`bot-trigger-fallback-${trigger.id}`}
          >
            {t(`trigger.configFallback.${trigger.configFallback}`)}
          </Badge>
        ) : null}
        <AffectedWorkDialog change={lifecycle.affecting} busy={inputBusy} />
      </div>
    </li>
  )
}

export function BotTriggersSection({ row }: { row: BotConsoleRow }) {
  const t = useTranslations("bots")
  const readiness = useBotWriteReadiness(BOT_WRITE_COMMANDS.setTriggerArmed)
  const actions = useBotControlActions()
  const triggerTitle = useBotTriggerTitle(row)

  if (row.triggers.length === 0) {
    return (
      <Empty className="border-none py-4">
        <EmptyHeader>
          <EmptyTitle className="text-sm">
            {row.orphaned ? t("triggers.orphanTitle") : t("triggers.emptyTitle")}
          </EmptyTitle>
          <EmptyDescription className="text-xs">
            {row.orphaned ? t("triggers.orphanBody") : t("triggers.emptyBody")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  // An orphan has no definition to reconcile against, so arming one would
  // write an override for a trigger that no longer exists.
  const canArm = readiness.can && !row.orphaned

  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">{t("automation.bindingHelp")}</p>
      <ul className="divide-y" data-testid="bot-triggers">
        {row.triggers.map((trigger) => (
          <TriggerRow
            key={trigger.id}
            trigger={trigger}
            installation={row}
            title={triggerTitle(trigger)}
            canArm={canArm}
            busy={actions.pending.has(`trigger:${trigger.id}`)}
            onArmedChange={(armed) => void actions.setTriggerArmed(row.id, trigger.id, armed)}
          />
        ))}
      </ul>
      {!canArm ? (
        // Rendered rather than hidden: a disabled switch with a reason says
        // "not from here", where an absent one says "this Bot has no trigger".
        <p className="text-[11px] leading-snug text-muted-foreground" data-testid="bot-arm-blocked">
          {row.orphaned
            ? t("trigger.armBlockedOrphan")
            : t(`write.reason.${readiness.availability.reason}`)}
        </p>
      ) : null}
    </div>
  )
}
