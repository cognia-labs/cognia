"use client"

/**
 * Export of runs. A summary downloads at once; the full content holds what the
 * runs read and wrote, so what it covers is shown before it is written.
 */

import { useState } from "react"
import { DownloadIcon } from "lucide-react"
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
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

export type RunExportChoice = "summary" | "summary-csv" | "full"

export function RunExportMenu({
  runCount,
  eventCount,
  csv = false,
  onExport,
  testId,
}: {
  /** Undefined until it is known which runs there are; nothing is exported before. */
  runCount: number | undefined
  /** Log entries the full content holds. Absent where it holds the run rows only. */
  eventCount?: number
  /** Offer the summary as a table too. */
  csv?: boolean
  onExport: (choice: RunExportChoice) => void
  testId: string
}) {
  const t = useTranslations("workflows.runs.export")
  const [confirming, setConfirming] = useState(false)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            aria-label={t("button")}
            disabled={runCount === undefined}
            data-testid={testId}
          >
            <DownloadIcon className="size-4 sm:mr-1.5" />
            <span className="hidden sm:inline">{t("button")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => onExport("summary")}>{t("summary")}</DropdownMenuItem>
          {csv ? (
            <DropdownMenuItem onSelect={() => onExport("summary-csv")}>
              {t("summaryCsv")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setConfirming(true)}>{t("full")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirm.title", { count: runCount ?? 0 })}</AlertDialogTitle>
            <AlertDialogDescription>{t("confirm.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>{t("confirm.started")}</li>
            <li>{t("confirm.produced")}</li>
            <li>{t("confirm.definition")}</li>
            {eventCount === undefined ? null : (
              <li>{t("confirm.events", { count: eventCount })}</li>
            )}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirm.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => onExport("full")}
              data-testid={`${testId}-confirm-full`}
            >
              {t("confirm.action")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
