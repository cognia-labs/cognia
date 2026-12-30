"use client"

/**
 * Shown while the Host waits for a person to approve this device before it
 * changes a plugin (`host-approval-prompt.ts`). The change continues where it
 * stopped once they have, so nothing the user reviewed is asked again.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  answerHostApproval,
  subscribeHostApproval,
  type HostApprovalQuestion,
} from "@/lib/plugin/lifecycle/host-approval-prompt"

export function PluginHostApprovalDialog() {
  const t = useTranslations("plugins.hostApproval")
  const [question, setQuestion] = useState<HostApprovalQuestion | null>(null)
  useEffect(() => subscribeHostApproval(setQuestion), [])

  if (!question) return null
  return (
    <Dialog open onOpenChange={(open) => !open && answerHostApproval("cancel", question)}>
      <DialogContent data-testid="plugin-host-approval">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t(question.code ? "body" : "bodyNoCode")}</DialogDescription>
        </DialogHeader>
        {question.code ? (
          <code className="w-fit rounded bg-muted px-3 py-2 font-mono text-lg tracking-widest">
            {question.code}
          </code>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => answerHostApproval("cancel", question)}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => answerHostApproval("retry", question)}
            data-testid="plugin-host-approval-continue"
          >
            {t("continue")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
