"use client"

import { createContext, useContext } from "react"
import { useTranslations } from "next-intl"

/**
 * The name of the corner button every dialog and sheet draws. The vendored
 * primitives in `components/ui/` know nothing of the app's languages and also
 * render outside a message catalog, so the text reaches them as a context with
 * an English default.
 */
const CloseLabelContext = createContext("Close")

export function useCloseLabel(): string {
  return useContext(CloseLabelContext)
}

/** Mounted wherever a message catalog is, so the label follows its language. */
export function CloseLabelProvider({ children }: { children: React.ReactNode }) {
  const t = useTranslations("common")
  return <CloseLabelContext value={t("close")}>{children}</CloseLabelContext>
}
