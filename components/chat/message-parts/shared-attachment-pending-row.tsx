"use client"

// Where a shared message's attachment goes while this device still fetches it
// (`lib/collab/shared-attachment-downloads.ts`). The message is readable
// meanwhile; the download retries by itself, so there is nothing to press.

import { useTranslations } from "next-intl"
import { FileClockIcon } from "lucide-react"

export interface SharedAttachmentPendingRowProps {
  filename?: string
}

export function SharedAttachmentPendingRow({ filename }: SharedAttachmentPendingRowProps) {
  const t = useTranslations("chatCollaboration")
  return (
    <div
      role="note"
      data-inert="shared-attachment-pending"
      className="border-muted-foreground/30 text-muted-foreground flex items-start gap-2 border-l-2 pl-3 text-xs"
    >
      <FileClockIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {filename
          ? t("sharedAttachmentPendingNamed", { name: filename })
          : t("sharedAttachmentPending")}
      </span>
    </div>
  )
}
