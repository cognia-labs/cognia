"use client"

/**
 * The evaluations that scored exactly one slot text (ADR-0236), drawn by the
 * slot editor through the `prompt-evaluation` port: beside the editor for the
 * text about to be published, and on each published revision in the history.
 *
 * Evidence only: it links a publish to the comparisons of its exact words
 * (by text digest) and never blocks one. It renders nothing when the text was
 * never scored.
 */

import { useEffect, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useTranslations } from "next-intl"
import { isEvalLabEnabled } from "@/lib/ai/eval/feature-flags"
import {
  listPromptEvaluationEvidence,
  promptTemplateDigest,
  type PromptEvaluationEvidence as Evidence,
} from "@/lib/ai/eval/prompt-evaluation"
import type { PromptEvaluationEvidenceProps } from "@/types/modules/ports/prompt-evaluation"

export function PromptEvaluationEvidence({
  promptId,
  body,
  compact = false,
}: PromptEvaluationEvidenceProps) {
  const t = useTranslations("eval.promptEvaluation.evidence")
  const tStatus = useTranslations("eval.runsList.status")
  const tState = useTranslations("eval.lab.run.states")
  const format = useFormatter()
  const labEnabled = isEvalLabEnabled()
  const [digest, setDigest] = useState<{ body: string; value: string } | null>(null)

  useEffect(() => {
    let live = true
    void promptTemplateDigest(body).then((value) => {
      if (live) setDigest({ body, value })
    })
    return () => {
      live = false
    }
  }, [body])

  const current = digest?.body === body ? digest.value : null
  const evidence = useLiveQuery(
    async () => (current ? listPromptEvaluationEvidence(promptId, current) : []),
    [promptId, current],
    [] as Evidence[]
  )
  if (evidence.length === 0) return null

  const date = (value: number) => format.dateTime(value, { dateStyle: "medium" })
  const describe = (item: Evidence) =>
    item.kind === "run"
      ? item.passAt1 === null
        ? t("runUngraded", {
            label: item.label,
            cases: item.caseCount,
            status: tStatus(item.status),
            date: date(item.createdAt),
          })
        : t("run", {
            label: item.label,
            rate: format.number(item.passAt1, { style: "percent", maximumFractionDigits: 0 }),
            cases: item.caseCount,
            status: tStatus(item.status),
            date: date(item.createdAt),
          })
      : t("experiment", {
          label: item.label,
          state: tState(item.state),
          date: date(item.createdAt),
        })
  const href = (item: Evidence) =>
    item.kind === "run"
      ? `/eval?dataset=${encodeURIComponent(item.datasetId)}`
      : labEnabled
        ? `/eval?project=${encodeURIComponent(item.projectId)}`
        : null

  if (compact) {
    return (
      <p className="text-muted-foreground text-[11px]" data-testid="prompt-evaluation-evidence">
        {t("compact", { count: evidence.length, latest: describe(evidence[0]) })}
      </p>
    )
  }
  return (
    <div className="space-y-1" data-testid="prompt-evaluation-evidence">
      <p className="text-xs font-medium">{t("title")}</p>
      <ul className="space-y-0.5">
        {evidence.map((item) => {
          const link = href(item)
          return (
            <li
              key={item.kind === "run" ? item.runId : item.experimentId}
              className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs"
            >
              <span>{describe(item)}</span>
              {link ? (
                <Link className="text-primary underline-offset-2 hover:underline" href={link}>
                  {t("open")}
                </Link>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
