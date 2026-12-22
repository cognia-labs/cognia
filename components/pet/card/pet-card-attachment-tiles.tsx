"use client"

// The files staged in the pet card's composer: a thumbnail or the file's type,
// its name, how far it is, and why it cannot go out. The reasons are the main
// composer's own words, since the same pipeline gives them.

import { useTranslations } from "next-intl"
import { Loader2Icon, RotateCwIcon, XIcon } from "lucide-react"
import { FileTypeIcon } from "@/components/shared/file-type-icon"
import { Button } from "@/components/ui/button"
import type { PetCardAttachment } from "@/hooks/pet/use-pet-card-attachments"
import {
  ATTACHMENT_REJECT_KEY,
  COMPOSER_MAX_ATTACHMENT_BYTES,
} from "@/lib/chat/attachments/prepare"
import { cn } from "@/lib/utils"

export interface PetCardAttachmentTilesProps {
  items: readonly PetCardAttachment[]
  onRemove: (id: string) => void
  onRetry: (id: string) => void
}

export function PetCardAttachmentTiles({ items, onRemove, onRetry }: PetCardAttachmentTilesProps) {
  const t = useTranslations("pet.card.attachments")
  const tAttach = useTranslations("chat.composer.attachments")
  if (items.length === 0) return null

  const problemOf = ({ phase }: PetCardAttachment): string | null => {
    if (phase.status === "failed") return t("failed")
    if (phase.status !== "rejected") return null
    if (phase.reason === "file-too-large") {
      return t("tooLarge", { max: COMPOSER_MAX_ATTACHMENT_BYTES / (1024 * 1024) })
    }
    // A reason this build has no words for still says the file was not read.
    const key = ATTACHMENT_REJECT_KEY[phase.reason] ?? ATTACHMENT_REJECT_KEY["parse-failed"]
    return tAttach(`rejectReason.${key}` as never)
  }

  const progressOf = ({ filename, phase }: PetCardAttachment): string | null => {
    if (phase.status === "uploading") {
      return t("uploading", { filename, percent: Math.round(phase.progress * 100) })
    }
    return phase.status === "preparing" ? t("preparing", { filename }) : null
  }

  return (
    <ul className="flex flex-wrap gap-1.5" data-testid="pet-card-attachments">
      {items.map((item) => {
        const problem = problemOf(item)
        const progress = progressOf(item)
        return (
          <li
            key={item.id}
            className={cn(
              "flex max-w-full items-center gap-1.5 rounded-md border bg-background/60 py-1 pr-1 pl-1.5 text-xs",
              problem ? "border-destructive/50" : "border-border"
            )}
            data-testid="pet-card-attachment"
            data-status={item.phase.status}
          >
            {progress ? (
              <span role="status" className="flex size-6 shrink-0 items-center justify-center">
                <Loader2Icon
                  className="size-3.5 animate-spin text-muted-foreground"
                  aria-label={progress}
                />
              </span>
            ) : item.previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- a local blob URL
              <img src={item.previewUrl} alt="" className="size-6 shrink-0 rounded object-cover" />
            ) : (
              <FileTypeIcon path={item.filename} className="size-4" />
            )}
            <span className="flex min-w-0 flex-col">
              <span className="max-w-40 truncate" title={item.filename}>
                {item.filename}
              </span>
              {problem ? (
                <span className="text-2xs text-pretty text-destructive" role="alert">
                  {problem}
                </span>
              ) : null}
            </span>
            {item.phase.status === "failed" ? (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6"
                onClick={() => onRetry(item.id)}
                aria-label={t("retry", { filename: item.filename })}
                data-testid="pet-card-attachment-retry"
              >
                <RotateCwIcon className="size-3.5" aria-hidden />
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6"
              onClick={() => onRemove(item.id)}
              aria-label={tAttach("removeAria", { filename: item.filename })}
              data-testid="pet-card-attachment-remove"
            >
              <XIcon className="size-3.5" aria-hidden />
            </Button>
          </li>
        )
      })}
    </ul>
  )
}
