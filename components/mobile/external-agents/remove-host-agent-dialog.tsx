"use client"

/**
 * The confirmation before a Host configuration is removed, shared by the list
 * card's overflow menu and the detail screen so both name the agent the same
 * way and nothing is removed on a single tap.
 */

import { useRef } from "react"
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
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type { ExternalAgentConfigRecord } from "@/types/agent/external-agent-config-store"

import { hostAgentName } from "./host-agent-family"

export interface RemoveHostAgentDialogProps {
  /** The configuration awaiting confirmation; `null` keeps the dialog closed. */
  record: ExternalAgentConfigRecord | null
  onCancel: () => void
  onConfirm: (record: ExternalAgentConfigRecord) => void
}

export function RemoveHostAgentDialog({ record, onCancel, onConfirm }: RemoveHostAgentDialogProps) {
  const t = useTranslations("mobile.externalAgents")
  const confirmedRef = useRef(false)
  const name = record ? hostAgentName(record) : ""
  return (
    <AlertDialog
      open={record !== null}
      onOpenChange={(open) => {
        if (open) return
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
            {t("deleteConfirmTitle", { name })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("deleteConfirmBody", { name })}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogFooter>
          <AlertDialogCancel className="h-11 sm:h-9">{t("deleteCancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            className="h-11 sm:h-9"
            onClick={() => {
              if (!record) return
              confirmedRef.current = true
              onConfirm(record)
            }}
            aria-label={t("removeAria", { name })}
            data-testid="host-agent-remove-confirm"
          >
            {t("deleteConfirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
