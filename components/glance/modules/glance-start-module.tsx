"use client"

/**
 * Get started module (ADR-0270 amendment A3): the first steps on a new device.
 * Open a project folder, start a conversation in a group chat, create a
 * scheduled task; each checked against live state, each opening its own door.
 *
 * `compact` is one line with the progress and the next step; `standard` lists
 * the steps; `expanded` adds what each step is for, side by side as far as
 * the width allows (the desktop welcome's full-width row). The columns fit
 * the steps listed, so a device that lists two fills the row with two. A home
 * surface stops drawing the module once every step is done (`speaksOnHome`);
 * the tray and the phone's drawer, which draw every visible module, show a
 * quiet "all set" line until the user hides it. "Hide" takes it out of this
 * surface's layout, the same edit as hiding it in the layout editor.
 */

import { useState, type ComponentType } from "react"
import { useTranslations } from "next-intl"
import { CalendarPlusIcon, CheckCircle2Icon, FolderOpenIcon, UsersIcon } from "lucide-react"

import { nextStartStep, startProgress } from "@/lib/glance/build-start"
import type { GlanceStartStep, GlanceStartStepId } from "@/lib/glance/snapshot"
import { cn } from "@/lib/utils"
import type { GlanceModuleSize } from "@cognia/plugin-contract/types/glance/layout"

import { useGlance } from "../glance-context"
import {
  GlanceCompactSection,
  GlanceLinkButton,
  GlanceRow,
  GlanceSection,
} from "../glance-primitives"

/** i18n keys under `glance.modules.start.steps`. */
const STEP_KEY: Record<GlanceStartStepId, string> = {
  folder: "folder",
  "group-chat": "groupChat",
  schedule: "schedule",
}

const STEP_ICON: Record<GlanceStartStepId, ComponentType<{ className?: string }>> = {
  folder: FolderOpenIcon,
  "group-chat": UsersIcon,
  schedule: CalendarPlusIcon,
}

export function GlanceStartModule({ size }: { size: GlanceModuleSize }) {
  const t = useTranslations("glance.modules.start")
  const tGlance = useTranslations("glance")
  const { snapshot, route, send, platform } = useGlance()
  const [failure, setFailure] = useState<string | null>(null)
  const start = snapshot.start ?? null
  const title = t("label")

  if (!start) {
    return (
      <GlanceSection moduleId="start" title={title}>
        <GlanceRow>
          <span className="text-muted-foreground">{t("loading")}</span>
        </GlanceRow>
      </GlanceSection>
    )
  }

  const { done, total } = startProgress(start)
  const next = nextStartStep(start)
  const stepTitle = (step: GlanceStartStep) => t(`steps.${STEP_KEY[step.id]}.title`)
  const stepAction = (step: GlanceStartStep) =>
    step.id === "group-chat" && step.create
      ? t("steps.groupChat.create")
      : t(`steps.${STEP_KEY[step.id]}.action`)
  const take = (step: GlanceStartStep) => {
    setFailure(null)
    route({ kind: "start-step", step: step.id })
  }
  const hide = async () => {
    setFailure(null)
    const errorKey = await send({ kind: "hide-module", id: "start" })
    if (errorKey) setFailure(tGlance(errorKey))
  }
  const progress = t("progress", { done, total })

  const hideButton = (
    <GlanceLinkButton onClick={() => void hide()} label={t("hideLabel")}>
      {t("hide")}
    </GlanceLinkButton>
  )
  const failureLine = failure ? (
    <p role="alert" className="mt-1 text-[12px] text-destructive">
      {failure}
    </p>
  ) : null

  if (size === "compact") {
    return (
      <GlanceCompactSection
        moduleId="start"
        title={title}
        onClick={next ? () => take(next) : undefined}
        label={next ? stepAction(next) : undefined}
        trailing={next ? undefined : hideButton}
        footer={failureLine}
      >
        <span className="tabular-nums text-muted-foreground">{progress}</span>
        <span aria-hidden className="text-muted-foreground/60">
          ·
        </span>
        <span className="truncate">{next ? stepTitle(next) : t("allDone")}</span>
      </GlanceCompactSection>
    )
  }

  if (!next) {
    return (
      <GlanceSection moduleId="start" title={title} aside={hideButton}>
        <GlanceRow
          leading={<CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />}
        >
          <span className="text-muted-foreground">{t("allDone")}</span>
        </GlanceRow>
        {failureLine}
      </GlanceSection>
    )
  }

  const meta = (
    <span className="truncate text-[11px] tabular-nums text-muted-foreground/80">{progress}</span>
  )

  if (size === "expanded") {
    return (
      <GlanceSection moduleId="start" title={title} meta={meta} aside={hideButton}>
        <ol
          className="-mx-2.5 grid min-w-0 grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-1"
          data-testid="glance-start-steps"
        >
          {start.steps.map((step) => {
            const Icon = STEP_ICON[step.id]
            const body = (
              <>
                <span className="flex items-center gap-2">
                  {step.done ? (
                    <CheckCircle2Icon aria-hidden className="size-4 shrink-0 text-success" />
                  ) : (
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span
                    className={cn(
                      "min-w-0 font-medium",
                      step.done &&
                        "text-muted-foreground line-through decoration-muted-foreground/40"
                    )}
                  >
                    {stepTitle(step)}
                  </span>
                  {step.done ? <span className="sr-only">{t("done")}</span> : null}
                </span>
                <span className="text-muted-foreground">
                  {t(`steps.${STEP_KEY[step.id]}.description`)}
                </span>
                {step.done ? null : (
                  <span className="mt-auto pt-1 font-medium text-[var(--link)]">
                    {stepAction(step)}
                  </span>
                )}
              </>
            )
            // No outline: a framed tile in the module's card is a card in a
            // card. The step stands on the card, inset by its own padding
            // (the list's negative margin keeps the text on the header's
            // edge), and only a hover or focus paints its area.
            const tile = cn(
              "flex h-full min-w-0 flex-col gap-1 rounded-lg p-2.5 text-left",
              platform === "mobile" ? "text-[14px]" : "text-[12.5px]"
            )
            return (
              <li key={step.id} data-glance-start-step={step.id} data-done={step.done}>
                {step.done ? (
                  <div className={cn(tile, "bg-transparent")}>{body}</div>
                ) : (
                  <button
                    type="button"
                    data-glance-nav
                    onClick={() => take(step)}
                    className={cn(
                      tile,
                      "w-full transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    )}
                  >
                    {body}
                  </button>
                )}
              </li>
            )
          })}
        </ol>
        {failureLine}
      </GlanceSection>
    )
  }

  return (
    <GlanceSection moduleId="start" title={title} meta={meta} aside={hideButton}>
      <ol className="min-w-0" data-testid="glance-start-steps">
        {start.steps.map((step) => {
          const Icon = STEP_ICON[step.id]
          return (
            <li key={step.id} data-glance-start-step={step.id} data-done={step.done}>
              {step.done ? (
                <GlanceRow
                  leading={
                    <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />
                  }
                >
                  <span className="text-muted-foreground line-through decoration-muted-foreground/40">
                    {stepTitle(step)}
                  </span>
                  <span className="sr-only">{t("done")}</span>
                </GlanceRow>
              ) : (
                <GlanceRow
                  leading={<Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
                  trailing={
                    <span className="shrink-0 text-[12px] text-[var(--link)]">
                      {stepAction(step)}
                    </span>
                  }
                  onClick={() => take(step)}
                  label={t("stepLabel", { step: stepTitle(step), action: stepAction(step) })}
                >
                  {stepTitle(step)}
                </GlanceRow>
              )}
            </li>
          )
        })}
      </ol>
      {failureLine}
    </GlanceSection>
  )
}
