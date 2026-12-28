"use client"

/**
 * An environment that somebody else saved or deleted while it was edited here.
 *
 * The edits stay in the form. This lists every part in which they differ from
 * what is stored now, with the stored value, and lets the person take that
 * value over. Saving again then writes the form as it stands.
 */

import { useTranslations } from "next-intl"
import { TriangleAlertIcon } from "lucide-react"

import {
  EnvironmentFieldValue,
  useEnvironmentFieldLabel,
} from "@/components/project-environment/environment-field-value"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { EnvironmentField } from "@/lib/project-environment/environment-differences"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

export interface ProjectEnvironmentConflictProps {
  /** What is stored now, `null` when it was deleted. */
  saved: ProjectEnvironment | null
  /** Where the form differs from `saved`. */
  fields: readonly EnvironmentField[]
  onTakeSaved(field: EnvironmentField): void
}

export function ProjectEnvironmentConflict({
  saved,
  fields,
  onTakeSaved,
}: ProjectEnvironmentConflictProps) {
  const t = useTranslations("projectEnvironment.conflict")
  const label = useEnvironmentFieldLabel()
  return (
    <Alert data-testid="project-environment-conflict">
      <TriangleAlertIcon className="size-4" />
      <AlertTitle>{t(saved ? "title" : "deletedTitle")}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>{t(saved ? "body" : "deletedBody")}</p>
        {saved ? (
          <ul className="w-full divide-y border-y">
            {fields.map((field) => (
              <li key={field} className="space-y-1.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">{label(field)}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    aria-label={t("takeSavedOf", { field: label(field) })}
                    onClick={() => onTakeSaved(field)}
                  >
                    {t("takeSaved")}
                  </Button>
                </div>
                <EnvironmentFieldValue environment={saved} field={field} />
              </li>
            ))}
          </ul>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
