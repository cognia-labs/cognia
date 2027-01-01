"use client"

/**
 * Confirmation for discarding working-tree changes. It shows the exact list the
 * Host answered, because that list, and nothing written after it, is what the
 * confirmation stands for. Whole files can be brought back afterwards; a single
 * hunk cannot, and the text says which of the two it is.
 *
 * Opened only by `useDiscardFlow`.
 */

import { useTranslations } from "next-intl"
import { RotateCcwIcon, TriangleAlertIcon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Spinner } from "@/components/ui/spinner"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type { GitDiscardTarget } from "@cognia/plugin-contract/types/git/index"

/** Rows shown before the rest becomes a count. */
export const DISCARD_LIST_LIMIT = 200

interface DiscardConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  /** The files that go; `null` while they are being read. */
  targets: readonly GitDiscardTarget[] | null
  /** The one file in question, when there is one. */
  fileName?: string | null
  /** One hunk of `fileName` instead of whole files. */
  hunkPatch?: string | null
  /** Everything in the repository, not a list somebody picked from. */
  everything?: boolean
  /** The list was read again because the files moved on under it. */
  changed?: boolean
  busy?: boolean
  /** Bound repository/branch summary shown in the confirmation prompt. */
  targetSummary?: string | null
}

export function DiscardConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  targets,
  fileName,
  hunkPatch,
  everything = false,
  changed = false,
  busy = false,
  targetSummary,
}: DiscardConfirmDialogProps) {
  const t = useTranslations("sourceControl")
  const isHunk = hunkPatch != null
  const only = targets?.length === 1 ? targets[0] : undefined
  const description = isHunk
    ? t("discard.confirmHunk", { file: fileName ?? "" })
    : everything
      ? t("discard.confirmEverything")
      : targets === null
        ? t("discard.reading")
        : fileName
          ? only && !only.tracked
            ? t("discard.confirmUntracked", { file: fileName })
            : t("discard.confirmFile", { file: fileName })
          : t("discard.confirmList", { count: targets.length })
  // One file named in the sentence above needs no list of one.
  const listed = !isHunk && targets !== null && !(fileName && only) ? targets : []

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="discard-confirm"
      >
        <DecisionDialogHeader
          tone="danger"
          icon={<RotateCcwIcon />}
          meta={
            targetSummary ? (
              <DecisionPill mono data-testid="discard-confirm-target">
                {targetSummary}
              </DecisionPill>
            ) : null
          }
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("discard.confirmTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {description}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogBody>
          {changed ? (
            <DecisionCallout
              tone="warning"
              role="alert"
              icon={<TriangleAlertIcon />}
              data-testid="discard-confirm-changed"
            >
              {t("discard.changed")}
            </DecisionCallout>
          ) : null}
          {isHunk ? (
            <DecisionSurfaceBox data-testid="discard-confirm-hunk">
              <pre className="max-h-60 overflow-auto px-3 py-2 font-mono text-[11.5px] leading-relaxed">
                {hunkPatch}
              </pre>
            </DecisionSurfaceBox>
          ) : targets === null ? (
            <div className="flex justify-center py-2" role="status">
              <Spinner aria-label={t("discard.reading")} />
            </div>
          ) : listed.length > 0 ? (
            <DecisionSurfaceBox>
              <ul
                className="max-h-60 divide-y divide-border/70 overflow-y-auto px-3 py-1"
                data-testid="discard-confirm-files"
              >
                {listed.slice(0, DISCARD_LIST_LIMIT).map((target) => (
                  <li
                    key={target.path}
                    className="flex items-baseline justify-between gap-2 py-1 text-xs"
                  >
                    <span className="min-w-0 font-mono text-[11.5px] break-all">{target.path}</span>
                    {target.tracked ? null : (
                      <span className="shrink-0 text-[11px] text-destructive">
                        {t("discard.untracked")}
                      </span>
                    )}
                  </li>
                ))}
                {listed.length > DISCARD_LIST_LIMIT ? (
                  <li className="py-1 text-xs text-muted-foreground">
                    {t("discard.more", { count: listed.length - DISCARD_LIST_LIMIT })}
                  </li>
                ) : null}
              </ul>
            </DecisionSurfaceBox>
          ) : null}
          {isHunk ? null : (
            <p className="text-xs text-muted-foreground">{t("discard.recoverable")}</p>
          )}
        </DecisionDialogBody>
        <DecisionDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy || (!isHunk && targets === null)}
            onClick={(event) => {
              // The dialog stays until the answer is in: a file that changed
              // while it was open brings back a new list, not a closed dialog.
              event.preventDefault()
              onConfirm()
            }}
            data-testid="discard-confirm-action"
          >
            {busy ? <Spinner className="size-3.5" /> : null}
            {t("discard.confirmAction")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
