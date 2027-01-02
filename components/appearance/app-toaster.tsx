"use client"

import { Toaster } from "@/components/ui/sonner"
import { useComponentStylesInEffect } from "@/lib/appearance/component-style-applier"
import { COMPONENT_STYLE_BY_KEY } from "@/lib/appearance/component-style-registry"
import type { ToasterProps } from "sonner"

const POSITIONS = COMPONENT_STYLE_BY_KEY.toast.choices?.find(({ id }) => id === "position")?.options

/** The app's toasts, in the corner chosen in Settings → Appearance → Components. */
export function AppToaster() {
  const chosen = useComponentStylesInEffect()?.toast?.choices?.position
  const position = POSITIONS?.some(({ id }) => id === chosen)
    ? (chosen as ToasterProps["position"])
    : undefined
  return (
    <Toaster
      position={position}
      // At the top they start below the title bar, and below a phone's notch.
      {...(position?.startsWith("top")
        ? {
            offset: { top: "calc(var(--chrome-h) + 1rem)" },
            mobileOffset: { top: "calc(env(safe-area-inset-top) + 1rem)" },
          }
        : null)}
    />
  )
}
