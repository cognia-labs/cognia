"use client"

import { createElement, useEffect, useState, type ComponentType } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"
import { useStableCallback } from "./use-stable-callback"

/**
 * Load the body without suspending its owner (a focused composer, or a
 * long-lived request listener). Keep visited panels mounted through close.
 * Pass a module-level loader so unrelated renders don't restart the request.
 */
export function useDeferredPanel<Props extends object>(
  open: boolean,
  load: () => Promise<ComponentType<Props>>,
  props: NoInfer<Props>,
  close: () => void
) {
  const [panel, setPanel] = useState<ComponentType<Props> | null>(null)
  const t = useTranslations("errorPage")
  const fail = useStableCallback((error: unknown) => {
    loggers.ui.warn("Panel import failed", { error: String(error) })
    toast.error(t("title"))
    close()
  })
  useEffect(() => {
    if (!open || panel) return
    let active = true
    void load().then(
      (component) => {
        if (active) setPanel(() => component)
      },
      (error: unknown) => {
        if (active) fail(error)
      }
    )
    return () => {
      active = false
    }
  }, [open, panel, load, fail])
  return panel ? createElement(panel, props) : null
}
