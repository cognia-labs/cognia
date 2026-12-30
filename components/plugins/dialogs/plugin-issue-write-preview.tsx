"use client"

import type { ReactNode } from "react"
import { useFormatter, useTranslations } from "next-intl"
import {
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import type { IssueWriteField, IssueWritePreview } from "@/lib/plugin/security/consent-broker"
import { ISSUE_PRIORITIES, ISSUE_STATUSES } from "@cognia/plugin-contract/types/issues/index"

/** Text a person has to read as a passage, not as a value in a row. */
const PASSAGES: readonly IssueWriteField["field"][] = ["description", "comment"]

/** Whole words where they fit; the row's own `break-all` splits ordinary text. */
const WRAP = "break-normal wrap-anywhere"

/** Everything one issue write would set, as the consent card asks about it. */
export function PluginIssueWritePreview({ write }: { write: IssueWritePreview }) {
  const t = useTranslations("plugins.consent.issueWrite")
  const tIssues = useTranslations("issues")
  const format = useFormatter()

  const show = ({ field, value }: IssueWriteField): ReactNode => {
    if (value === null) return t("cleared")
    const status = ISSUE_STATUSES.find((known) => known === value)
    if (field === "status" && status) return tIssues(`status.${status}`)
    const priority = ISSUE_PRIORITIES.find((known) => known === value)
    if (field === "priority" && priority) return tIssues(`priority.${priority}`)
    if (field === "triage" && value === "pending") return t("inTriage")
    if (field === "dueDate" && typeof value === "number")
      return format.dateTime(value, { dateStyle: "medium" })
    return String(value)
  }

  const rows = write.fields.filter((item) => !PASSAGES.includes(item.field) || item.value === null)
  const passages = write.fields.filter((item) => !rows.includes(item))

  return (
    <section className="space-y-2.5" data-testid="plugin-issue-write-preview">
      <DecisionSurfaceBox>
        <DecisionKeyValueList>
          <DecisionKeyValueRow
            label={t(write.action === "create" ? "project" : "issue")}
            value={<span className={WRAP}>{write.target}</span>}
            mono={false}
          />
          {rows.map((item, index) => (
            <DecisionKeyValueRow
              key={index}
              label={t(`fields.${item.field}`)}
              value={<span className={WRAP}>{show(item)}</span>}
              mono={false}
            />
          ))}
        </DecisionKeyValueList>
      </DecisionSurfaceBox>
      {passages.map((item) => (
        <div key={item.field} className="space-y-1">
          <h4 className="text-xs font-medium">{t(`fields.${item.field}`)}</h4>
          <p className="rounded-lg bg-muted/70 p-2 text-xs wrap-anywhere whitespace-pre-wrap">
            {show(item)}
          </p>
        </div>
      ))}
      <p className="text-[11px] leading-snug text-muted-foreground">{t("hint")}</p>
    </section>
  )
}
