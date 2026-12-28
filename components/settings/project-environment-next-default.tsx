"use client"

/**
 * Asked when the workspace's default environment is switched off or deleted:
 * which one its conversations use from then on. Nothing is written before the
 * answer, so the workspace is never left with a default that cannot be used.
 */

import { useId, useState } from "react"
import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

const NONE = "none"

export interface ProjectEnvironmentNextDefaultProps {
  open: boolean
  /** The environment that stops being the default. */
  name: string
  /** The enabled environments that can follow it. */
  candidates: readonly ProjectEnvironment[]
  onChoose(environmentId: string | null): void
  onCancel(): void
}

export function ProjectEnvironmentNextDefault({
  open,
  onCancel,
  ...question
}: ProjectEnvironmentNextDefaultProps) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => (next ? undefined : onCancel())}>
      <AlertDialogContent>
        <Question {...question} />
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Mounted with the dialog, so every time it is asked afresh. */
function Question({
  name,
  candidates,
  onChoose,
}: Pick<ProjectEnvironmentNextDefaultProps, "name" | "candidates" | "onChoose">) {
  const t = useTranslations("projectEnvironment.nextDefault")
  const id = useId()
  const [picked, setPicked] = useState(NONE)
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{t("title")}</AlertDialogTitle>
        <AlertDialogDescription>{t("body", { name })}</AlertDialogDescription>
      </AlertDialogHeader>
      <div className="space-y-1">
        <Label htmlFor={id} className="text-xs">
          {t("label")}
        </Label>
        <Select value={picked} onValueChange={setPicked}>
          <SelectTrigger id={id} className="w-full" data-testid="next-default-environment">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{t("none")}</SelectItem>
            {candidates.map((candidate) => (
              <SelectItem key={candidate.id} value={`id:${candidate.id}`}>
                {candidate.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
        <AlertDialogAction
          onClick={() => onChoose(picked === NONE ? null : picked.slice("id:".length))}
        >
          {t("confirm")}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}
