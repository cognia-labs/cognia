"use client"

/** The one list of workspaces a schedule can belong to: to create one in, or to move one to. */

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { acceptsWorkspaceMove } from "@/lib/workspace/workspace-removal"
import { useProjectStore } from "@/stores/project/project-store"

/**
 * Radix refuses an empty string as an item value, and "no workspace" is a real
 * choice rather than the absence of one, so it needs a value of its own.
 */
const UNBOUND = "__unbound__"

export interface TaskWorkspaceSelectProps {
  id?: string
  /** `null`: it belongs to no workspace and is listed in every one. */
  value: string | null
  onChange: (workspaceId: string | null) => void
  disabled?: boolean
  title?: string
  "aria-describedby"?: string
}

export function TaskWorkspaceSelect({
  value,
  onChange,
  disabled,
  title,
  ...trigger
}: TaskWorkspaceSelectProps) {
  const t = useTranslations("scheduler.workspaceMove")
  const projects = useProjectStore((s) => s.projects)
  const available = useMemo(() => projects.filter((p) => acceptsWorkspaceMove(p)), [projects])

  /**
   * A task can point at a workspace that was archived or deleted. Radix renders
   * an EMPTY trigger for a value with no matching item, so the dangling id gets
   * an item of its own rather than being silently blanked. Naming the id the
   * task actually holds is the only way the user can tell "unbound" apart from
   * "bound to something that is gone".
   */
  const dangling = value && !available.some((p) => p.id === value) ? value : null

  return (
    <Select
      value={value ?? UNBOUND}
      disabled={disabled}
      onValueChange={(next) => onChange(next === UNBOUND ? null : next)}
    >
      <SelectTrigger aria-label={t("label")} size="sm" title={title} {...trigger}>
        <SelectValue placeholder={t("placeholder")} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={UNBOUND}>{t("unbound")}</SelectItem>
        {available.map((project) => (
          <SelectItem key={project.id} value={project.id}>
            {project.name || project.id}
          </SelectItem>
        ))}
        {dangling ? (
          <SelectItem value={dangling} disabled>
            {t("missingWorkspace", { id: dangling })}
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  )
}
