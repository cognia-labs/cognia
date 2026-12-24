"use client"

/** The text of one result a member left behind, read when it is opened. */

import { useTranslations } from "next-intl"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { useRunMaterial } from "@/hooks/agent-runs/use-run-collaboration"
import type { RunMaterial } from "@/lib/execution/run-collaboration-source"

export function AtlasMaterialDialog({
  runId,
  material,
  onClose,
}: {
  runId: string
  material: RunMaterial
  onClose: () => void
}) {
  const t = useTranslations("runAtlas")
  const state = useRunMaterial(runId, material.id)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[80dvh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-words">{material.title}</DialogTitle>
          <DialogDescription>{t(`materialKind.${material.kind}`)}</DialogDescription>
        </DialogHeader>
        {state.status === "loading" ? (
          <Skeleton className="h-40 w-full" />
        ) : state.status === "ready" ? (
          <div className="min-h-0 flex-1 overflow-auto">
            <pre className="rounded-md bg-muted p-3 text-xs break-words whitespace-pre-wrap">
              {state.text}
            </pre>
            {state.truncated && (
              <p className="pt-2 text-xs text-muted-foreground">{t("materialTruncated")}</p>
            )}
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {t(state.status === "absent" ? "materialAbsent" : "materialFailed")}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}
