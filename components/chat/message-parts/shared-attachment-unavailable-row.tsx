"use client"

// The placeholder a shared conversation shows where an attachment's bytes
// can no longer be read (ADR-0262 §4, audit F06): they never reached the
// server, or the attachment was deleted. Inert: there is nothing to open or
// retry from here, only the name of what was attached.

import { useTranslations } from "next-intl"
import { FileXIcon } from "lucide-react"

export interface SharedAttachmentUnavailableRowProps {
  filename?: string
}

export function SharedAttachmentUnavailableRow({ filename }: SharedAttachmentUnavailableRowProps) {
  const t = useTranslations("chatCollaboration")
  return (
    <div
      role="note"
      data-inert="shared-attachment-unavailable"
      className="border-muted-foreground/30 text-muted-foreground flex items-start gap-2 border-l-2 pl-3 text-xs"
    >
      <FileXIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <span className="text-foreground/80 font-medium">
          {filename
            ? t("sharedAttachmentUnavailableNamed", { name: filename })
            : t("sharedAttachmentUnavailable")}
        </span>{" "}
        <span>{t("sharedAttachmentUnavailableDetail")}</span>
      </span>
    </div>
  )
}
