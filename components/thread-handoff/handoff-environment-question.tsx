"use client"

/**
 * Asked when a conversation goes on on a Host that cannot use its environment
 * (ADR-0281). Nothing has been sent yet, and nothing is chosen for the person.
 */

import { useId } from "react"
import { useTranslations } from "next-intl"

import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type {
  HandoffEnvironmentAnswer,
  HandoffEnvironmentPlan,
} from "@/lib/thread-handoff/environment"

const keyOf = (answer: HandoffEnvironmentAnswer): string =>
  answer.kind === "environment" ? `id:${answer.environmentId}` : answer.kind

export interface HandoffEnvironmentQuestionProps {
  question: Extract<HandoffEnvironmentPlan, { kind: "ask" }>
  host: string
  answer: HandoffEnvironmentAnswer | null
  onAnswer(answer: HandoffEnvironmentAnswer): void
  disabled?: boolean
}

export function HandoffEnvironmentQuestion({
  question,
  host,
  answer,
  onAnswer,
  disabled,
}: HandoffEnvironmentQuestionProps) {
  const t = useTranslations("threadHandoff.source.environment")
  const id = useId()
  const name = question.name ?? ""
  const options: { answer: HandoffEnvironmentAnswer; label: string; hint?: string }[] = [
    ...question.offered.map((environment) => ({
      answer: { kind: "environment" as const, environmentId: environment.id },
      label: environment.name,
    })),
    ...(question.copy
      ? [
          {
            answer: { kind: "copy" as const },
            label: t("copy", { name, host }),
            hint: t("copyHint"),
          },
        ]
      : []),
    { answer: { kind: "none" }, label: t("none") },
  ]
  return (
    <div
      className="space-y-3 rounded-md border p-3 text-sm"
      data-testid="thread-handoff-environment"
    >
      <div>
        <p id={`${id}-title`} className="font-medium">
          {t("title", { host })}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(`problem.${question.problem}`, { host, name })}
        </p>
      </div>
      <RadioGroup
        aria-labelledby={`${id}-title`}
        value={answer ? keyOf(answer) : ""}
        onValueChange={(key) => {
          const picked = options.find((option) => keyOf(option.answer) === key)
          if (picked) onAnswer(picked.answer)
        }}
        disabled={disabled}
        className="gap-2"
      >
        {options.map((option) => {
          const key = keyOf(option.answer)
          return (
            <div key={key} className="flex items-start gap-2">
              <RadioGroupItem value={key} id={`${id}-${key}`} className="mt-0.5" />
              <div className="min-w-0">
                <Label htmlFor={`${id}-${key}`} className="font-normal break-words">
                  {option.label}
                </Label>
                {option.hint ? (
                  <p className="text-xs text-muted-foreground">{option.hint}</p>
                ) : null}
              </div>
            </div>
          )
        })}
      </RadioGroup>
    </div>
  )
}
