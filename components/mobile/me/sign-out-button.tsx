"use client"

/**
 * Destructive "Sign Out" button at the bottom of the mobile profile
 * screen. Hooks into `useCompanionSignOut` which gates the action behind
 * `verify()` (biometric prompt — skipped when policy is off or device
 * has no biometric enrolled), then clears the Anthropic credential and
 * removes the active pairing (asking which saved Host takes over when there
 * are others) before navigating to `/pair` or home.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { LogOutIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { useChoiceDialog } from "@/components/shared/confirm-dialog"
import { useCompanionSignOut } from "@/hooks/companion/use-companion-sign-out"
import type { CompanionHostRecord } from "@/lib/companion/credential-book"
import { cn } from "@/lib/utils"

export interface SignOutButtonProps {
  className?: string
}

export function SignOutButton({ className }: SignOutButtonProps) {
  const t = useTranslations("mobile.me.signOut")
  const { choose, dialog: fallbackDialog } = useChoiceDialog()
  const chooseFallback = useCallback(
    (alternatives: CompanionHostRecord[]) =>
      choose({
        title: t("fallbackTitle"),
        description: t("fallbackDescription"),
        fieldLabel: t("fallbackField"),
        confirmLabel: t("fallbackConfirm"),
        destructive: true,
        options: alternatives.map((host) => ({
          value: host.hostId,
          label: host.label || host.hostId,
          description: host.hostId,
        })),
        testid: "me-sign-out-fallback",
      }),
    [choose, t]
  )
  const { signOut, pending } = useCompanionSignOut({
    prompt: {
      reason: t("biometricReason"),
      title: t("biometricTitle"),
      description: t("biometricDescription"),
    },
    chooseFallback,
  })
  const [open, setOpen] = useState(false)

  const onConfirm = useCallback(async () => {
    let outcome
    try {
      outcome = await signOut()
    } catch (cause) {
      setOpen(false)
      toast.error(
        t("errorToast", { reason: cause instanceof Error ? cause.message : String(cause) })
      )
      return
    }
    if (outcome.kind === "ok") {
      // The hook already routes us to /pair; the toast is a courtesy.
      toast.success(t("successToast"))
      setOpen(false)
      return
    }
    setOpen(false)
    if (outcome.reason === "cancelled") return
    if (outcome.reason === "lockout") {
      toast.error(t("lockoutToast"))
      return
    }
    if (outcome.reason === "scope_changed") {
      toast.error(t("scopeChangedToast"))
      return
    }
    if (outcome.reason === "account_missing") {
      toast.error(t("accountMissingToast"))
      return
    }
    if (outcome.reason === "fallback_invalid") {
      toast.error(t("fallbackInvalidToast"))
      return
    }
    toast.error(t("errorToast", { reason: outcome.message ?? "" }))
  }, [signOut, t])

  return (
    <>
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="destructive"
          size="lg"
          className={cn("w-full justify-center gap-2", className)}
          data-testid="me-sign-out"
          disabled={pending}
        >
          <LogOutIcon className="size-4" aria-hidden="true" />
          {t("cta")}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("confirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("confirmDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="me-sign-out-cancel">{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={(e) => {
              e.preventDefault()
              void onConfirm()
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            data-testid="me-sign-out-confirm"
          >
            {pending ? t("pending") : t("confirmAction")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    {fallbackDialog}
    </>
  )
}
