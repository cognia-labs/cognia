"use client"

/**
 * The phone's "Share…" (ADR-0270 §12): one entry in the ⋮ menu for the two
 * ways a conversation leaves this device — people joining it live, or a copy
 * of it (a file, or a link to a read-only copy). The ⋮ menu used to list them
 * as two items, and which one a user wanted was the question it left them to
 * answer from two labels.
 *
 * The sheet only chooses. The shell owns both surfaces it leads to (the shared
 * session sheet and the export dialog) and opens the one picked once this
 * sheet has closed.
 */

import { DownloadIcon, UsersIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import type { ReactNode } from "react"

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer"
import { useBackDismiss } from "@/hooks/ui/use-back-dismiss"
import { cn } from "@/lib/utils"

export interface MobileShareSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Invite people to the conversation live. */
  onInvite: () => void
  /**
   * Why live sharing is not offered here, already translated. The row stays,
   * inert, and says so: a missing server reads as a missing server, not a
   * missing feature.
   */
  inviteUnavailableReason?: string | null
  /** Export it as a file or a link to a read-only copy. */
  onExport: () => void
}

export function MobileShareSheet({
  open,
  onOpenChange,
  onInvite,
  inviteUnavailableReason,
  onExport,
}: MobileShareSheetProps) {
  const t = useTranslations("mobile.shell")
  // Android hardware / browser back closes the sheet instead of navigating.
  useBackDismiss(open, () => onOpenChange(false))

  const choose = (action: () => void) => {
    onOpenChange(false)
    action()
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-testid="mobile-share-sheet">
        <DrawerHeader className="text-left">
          <DrawerTitle>{t("shareSheetTitle")}</DrawerTitle>
          <DrawerDescription className="sr-only">{t("shareSheetDescription")}</DrawerDescription>
        </DrawerHeader>
        <div className="flex flex-col gap-1 px-2 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]">
          <ShareRow
            icon={<UsersIcon className="size-5" aria-hidden />}
            title={t("shareInvite")}
            hint={inviteUnavailableReason ?? t("shareInviteHint")}
            disabled={Boolean(inviteUnavailableReason)}
            onClick={() => choose(onInvite)}
            testId="mobile-share-invite"
          />
          <ShareRow
            icon={<DownloadIcon className="size-5" aria-hidden />}
            title={t("shareExport")}
            hint={t("shareExportHint")}
            onClick={() => choose(onExport)}
            testId="mobile-share-export"
          />
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function ShareRow({
  icon,
  title,
  hint,
  disabled = false,
  onClick,
  testId,
}: {
  icon: ReactNode
  title: string
  hint: string
  disabled?: boolean
  onClick: () => void
  testId: string
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "flex min-h-14 w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left outline-none transition-colors",
        "focus-visible:ring-2 focus-visible:ring-ring active:bg-accent/60",
        "disabled:cursor-not-allowed disabled:opacity-60"
      )}
    >
      <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground">{hint}</span>
      </span>
    </button>
  )
}
