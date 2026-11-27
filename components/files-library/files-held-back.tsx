"use client"

/**
 * How Files labels something it holds back (CLAUDE.md rule 7): where to do it
 * instead ("On the desktop"), or, when it is not offered anywhere yet, why
 * (`files.heldBack.<reason>`, e.g. team files without favorites in their first
 * version, ADR-0262 S5). One wording for menus, tabs and buttons alike.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import type { FilesHeldBack } from "@/lib/files-library/ops"

export function useFilesHeldBackHint(): (heldBack: FilesHeldBack) => string {
  const t = useTranslations("files")
  return useCallback(
    (heldBack: FilesHeldBack) => {
      const reason = `heldBack.${heldBack.reason}`
      if (t.has(reason)) return t(reason)
      return heldBack.remedy === "desktop" ? t("remote.onDesktop") : t("heldBack.notOffered")
    },
    [t]
  )
}
