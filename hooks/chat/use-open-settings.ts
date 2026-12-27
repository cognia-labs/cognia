"use client"

import { useCallback } from "react"
import { useRouter } from "next/navigation"

import { SETTINGS_ROUTE, settingsHref } from "@/lib/settings/deep-link"

/** Opens the app settings, for a chat pane outside the shell that has its own handler. */
export function useOpenSettings(): (
  section?: string,
  params?: Readonly<Record<string, string>>
) => void {
  const router = useRouter()
  return useCallback(
    (section, params) =>
      router.push(
        section
          ? settingsHref(section as Parameters<typeof settingsHref>[0], { params })
          : SETTINGS_ROUTE
      ),
    [router]
  )
}
