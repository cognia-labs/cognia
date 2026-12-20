"use client"

import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { isTauri } from "@/lib/tauri"
import { openExternal } from "@/lib/tauri/opener"

export interface AboutExternalLinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  "href" | "onClick"
> {
  href: string
  children: ReactNode
}

/**
 * Semantic external link for the About surfaces (G14): preserves native `<a href>`
 * affordances (right-click copy link, modified-click new tab on web, hover preview,
 * screen-reader link role) while routing standard clicks through `openExternal`
 * and surfacing failures via toast instead of leaving unhandled rejections.
 */
export function AboutExternalLink({
  href,
  children,
  rel = "noopener noreferrer",
  target = "_blank",
  ...rest
}: AboutExternalLinkProps) {
  const t = useTranslations("settings.about")

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      !isTauri() &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
    ) {
      return
    }
    event.preventDefault()
    void openExternal(href).catch((error: unknown) => {
      toast.error(
        t("whatsNew.openFailed", {
          error: error instanceof Error ? error.message : String(error),
        })
      )
    })
  }

  return (
    <a href={href} target={target} rel={rel} onClick={handleClick} {...rest}>
      {children}
    </a>
  )
}
