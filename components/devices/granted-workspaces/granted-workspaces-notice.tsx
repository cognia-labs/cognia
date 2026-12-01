"use client"

import Link from "next/link"
import { useTranslations } from "next-intl"
import { FolderLockIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { GRANTED_WORKSPACES_ROUTE } from "@/lib/runtime/surface-contract"

/**
 * The way in for a restricted paired device (ADR-0245): on `/devices`, which
 * it can reach, a pointer to the one thing its grants let it do. Shown only
 * when the Host answered with grants (`useGrantedWorkspaces`), so an owner's
 * device never sees it.
 */
export function GrantedWorkspacesNotice({ count }: { count: number }) {
  const t = useTranslations("devices.grantedWorkspaces.notice")
  return (
    <Alert className="px-3 py-2" data-testid="granted-workspaces-notice">
      <FolderLockIcon className="size-4" aria-hidden="true" />
      <AlertTitle className="text-xs">{t("title")}</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-1.5 text-[11px] leading-snug">
        <span>{t("body", { count })}</span>
        <Button asChild size="sm" variant="outline" className="h-7 text-xs">
          <Link href={GRANTED_WORKSPACES_ROUTE} data-testid="granted-workspaces-notice-open">
            {t("open")}
          </Link>
        </Button>
      </AlertDescription>
    </Alert>
  )
}
