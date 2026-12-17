"use client"

/**
 * Generic confirm dialog layered on the shared `AlertDialog` primitive and
 * `DecisionDialogShell`, for destructive or warning flows that want one widget
 * with consistent wording, a clear semantic icon badge, and an optional
 * type-to-confirm guard.
 *
 * Not a replacement for `components/a2ui/delete-confirm-dialog.tsx` (a2ui-
 * namespaced), `components/scheduler/task-confirmation-dialog.tsx`
 * (scheduler-shaped) or the promise-based `useConfirmDialog` beside this
 * file. It is string-prop driven, so callers pass already-translated copy.
 */

import { useId, useState } from "react"
import { AlertTriangleIcon, ShieldAlertIcon } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"

export interface ConfirmActionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
  /** Visual tone of the dialog icon and confirm button. Defaults to "destructive". */
  tone?: "destructive" | "warning"
  /**
   * When set, the confirm button stays disabled until the user types this
   * exact string. The label above the input is `typeToConfirmLabel`.
   */
  typeToConfirm?: string
  typeToConfirmLabel?: string
  typeToConfirmPlaceholder?: string
  onConfirm: () => void | Promise<void>
}

export function ConfirmActionDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  tone = "destructive",
  typeToConfirm,
  typeToConfirmLabel,
  typeToConfirmPlaceholder,
  onConfirm,
}: ConfirmActionDialogProps) {
  const inputId = useId()
  const guardKey = `${open ? "open" : "closed"}:${typeToConfirm ?? ""}`
  const [typedState, setTypedState] = useState<{ key: string; value: string }>({
    key: guardKey,
    value: "",
  })
  const typed = typedState.key === guardKey ? typedState.value : ""
  const confirmDisabled = typeToConfirm !== undefined && typed !== typeToConfirm
  const isDestructive = tone === "destructive"

  const handleOpenChange = (next: boolean) => {
    if (!next) setTypedState({ key: guardKey, value: "" })
    onOpenChange(next)
  }

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}>
        <DecisionDialogHeader
          tone={isDestructive ? "danger" : "warning"}
          icon={isDestructive ? <AlertTriangleIcon /> : <ShieldAlertIcon />}
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {title}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {description}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        {typeToConfirm !== undefined ? (
          <DecisionDialogBody>
            <div className="space-y-1.5">
              {typeToConfirmLabel ? (
                <Label htmlFor={inputId} className="text-xs">
                  {typeToConfirmLabel}
                </Label>
              ) : null}
              <Input
                id={inputId}
                value={typed}
                onChange={(e) => setTypedState({ key: guardKey, value: e.target.value })}
                placeholder={typeToConfirmPlaceholder ?? typeToConfirm}
                className="h-9 text-xs"
                data-testid="confirm-type-to-confirm"
              />
            </div>
          </DecisionDialogBody>
        ) : null}
        <DecisionDialogFooter>
          <AlertDialogCancel>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            variant={isDestructive ? "destructive" : "default"}
            disabled={confirmDisabled}
            onClick={() => {
              void onConfirm()
            }}
          >
            {confirmLabel}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
