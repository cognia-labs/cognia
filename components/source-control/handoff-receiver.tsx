"use client"

/**
 * A paired device asked to go on here with what it shows in Source Control.
 * The window only asks: the person at it may be in the middle of something
 * else. The note stays until it is answered, and a newer one replaces it.
 */

import { useEffect } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { sourceControlHref } from "@/lib/git/commands"
import { onHandoff } from "@/lib/scm/handoff"

const TOAST_ID = "source-control-handoff"

export function HandoffReceiver() {
  const t = useTranslations("sourceControl.handoff")
  const router = useRouter()
  useEffect(
    () =>
      onHandoff(({ rootDir, workspace, device, branch, file, tool }) => {
        toast.info(device ? t("received", { device }) : t("receivedUnnamed"), {
          id: TOAST_ID,
          description: [workspace, branch, file?.path].filter(Boolean).join(" · "),
          duration: Infinity,
          closeButton: true,
          action: {
            label: t("open"),
            onClick: () =>
              router.push(
                sourceControlHref(rootDir, file ?? undefined, undefined, { branch, tool })
              ),
          },
        })
      }),
    [router, t]
  )
  return null
}
