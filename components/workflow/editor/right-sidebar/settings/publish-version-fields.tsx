"use client"

/** The name and release notes the next published version gets. */

import { useTranslations } from "next-intl"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"

export interface PublishVersionLabel {
  versionName: string
  releaseNotes: string
}

export const EMPTY_VERSION_LABEL: PublishVersionLabel = { versionName: "", releaseNotes: "" }

/** The label as publishing takes it: trimmed, and left out where empty. */
export function versionLabelOptions({
  versionName,
  releaseNotes,
}: PublishVersionLabel): Partial<PublishVersionLabel> {
  return {
    ...(versionName.trim() ? { versionName: versionName.trim() } : {}),
    ...(releaseNotes.trim() ? { releaseNotes: releaseNotes.trim() } : {}),
  }
}

export function PublishVersionFields({
  value,
  onChange,
}: {
  value: PublishVersionLabel
  onChange: (value: PublishVersionLabel) => void
}) {
  const t = useTranslations("workflowEditor.settings.publish")
  return (
    <div className="space-y-1.5">
      <Input
        value={value.versionName}
        onChange={(event) => onChange({ ...value, versionName: event.target.value })}
        placeholder={t("versionNamePlaceholder")}
        aria-label={t("versionName")}
      />
      <Textarea
        value={value.releaseNotes}
        onChange={(event) => onChange({ ...value, releaseNotes: event.target.value })}
        placeholder={t("releaseNotesPlaceholder")}
        aria-label={t("releaseNotes")}
        rows={3}
      />
    </div>
  )
}
