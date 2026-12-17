"use client"

/**
 * Deleting a skill, and deciding what happens to its recordings.
 *
 * Two decisions, not one. Removing a skill made by the recorder does not imply
 * discarding the capture it came from — a user may well want to keep the source
 * and make another skill from it — and destroying the only copy of a recording
 * is not something to infer from a click on "Delete".
 *
 * So the extra checkbox appears only when there is a recording behind the skill,
 * and it defaults to **off**: the destructive half is opt-in.
 */

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"

interface Props {
  open: boolean
  skillName: string
  /** How many recorded source versions this skill has. */
  recordingCount?: number
  onCancel: () => void
  onConfirm: (options: { deleteRecordings: boolean }) => void
}

export function SkillDeleteDialog({
  open,
  skillName,
  recordingCount = 0,
  onCancel,
  onConfirm,
}: Props) {
  const t = useTranslations("skills.delete")
  const [deleteRecordings, setDeleteRecordings] = useState(false)
  const confirmedRef = useRef(false)

  // Never carried between dialogs: a checkbox someone ticked for one skill must
  // not silently destroy the next skill's recordings. Adjusted during render
  // rather than in an effect — an effect would let one frame of the reopened
  // dialog paint with the previous skill's answer still ticked.
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (!open) setDeleteRecordings(false)
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next) return
        if (confirmedRef.current) {
          confirmedRef.current = false
          return
        }
        onCancel()
      }}
    >
      <AlertDialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}>
        <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("body", { name: skillName })}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        {recordingCount > 0 ? (
          <DecisionDialogBody>
            <div className="space-y-1 rounded-lg bg-muted/70 p-3">
              <div className="flex items-start gap-2.5">
                <Checkbox
                  id="skill-delete-recordings"
                  className="mt-0.5"
                  checked={deleteRecordings}
                  onCheckedChange={(checked) => setDeleteRecordings(checked === true)}
                />
                <div className="space-y-1">
                  <Label
                    htmlFor="skill-delete-recordings"
                    className="cursor-pointer text-sm font-medium"
                  >
                    {t("bundles.label", { count: recordingCount })}
                  </Label>
                  <p className="text-xs text-muted-foreground">{t("bundles.hint")}</p>
                </div>
              </div>
            </div>
          </DecisionDialogBody>
        ) : null}
        <DecisionDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              confirmedRef.current = true
              onConfirm({ deleteRecordings })
            }}
          >
            {t("confirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
