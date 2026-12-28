"use client"

/**
 * What still stands between the timeline and a skill.
 *
 * Listed rather than counted. "3 problems" makes the user hunt; naming each
 * one, with the row it is on, is the difference between a checklist and a
 * puzzle.
 */

import { useTranslations } from "next-intl"
import { AlertCircle } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import type { ReviewBlocker } from "@/lib/skills/recording/step-model"

interface Props {
  blockers: readonly ReviewBlocker[]
  /** Says why the list is here, away from the timeline it is about. */
  intro?: string
}

export function ReviewBlockers({ blockers, intro }: Props) {
  const t = useTranslations("skills.recorder.review.blockers")
  if (blockers.length === 0) return null

  const describe = (blocker: ReviewBlocker) => {
    switch (blocker.code) {
      case "noIncludedSteps":
        return t("noIncludedSteps")
      case "stepNeedsIntent":
        return t("stepNeedsIntent", { position: blocker.position })
      case "unconfirmedVariable":
        return t("unconfirmedVariable", {
          position: blocker.position,
          name: blocker.name.trim() || "none",
        })
    }
  }

  return (
    <Alert>
      <AlertCircle className="size-4" aria-hidden />
      <AlertDescription className="space-y-1 text-xs">
        {intro ? <p>{intro}</p> : null}
        <ul className="list-disc space-y-1 pl-4">
          {blockers.map((blocker, index) => (
            <li key={`${blocker.code}-${index}`}>{describe(blocker)}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}
