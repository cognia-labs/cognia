"use client"

// A message something else left in the pet conversation (ADR-0273 §10), word
// for word and as plain text: nobody reviewed it, so it gets no markup, no
// images and no buttons of its own. Its source is named above it and can be
// opened or stopped.

import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  BlocksIcon,
  ExternalLinkIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  WorkflowIcon,
} from "lucide-react"
import { usePetCompanion } from "@/components/chat/message-parts/pet-push-row"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { PetCompanionPort } from "@/types/modules/ports/pet-companion"
import type { PetDelivery } from "@cognia/plugin-contract/types/pet/index"

const ICONS = {
  plugin: BlocksIcon,
  workflow: WorkflowIcon,
  agent: MessagesSquareIcon,
} satisfies Record<PetDelivery["source"]["kind"], unknown>

export function PetDeliveryCard({ delivery }: { delivery: PetDelivery }) {
  const t = useTranslations("chat.petDelivery")
  const companion = usePetCompanion()
  const { source, title, text, link, truncated } = delivery
  const { name } = source
  const Icon = ICONS[source.kind]

  const act = async (run: (pet: PetCompanionPort) => Promise<void>): Promise<boolean> => {
    try {
      const pet = await companion()
      if (!pet) throw new Error("no pet here")
      await run(pet)
      return true
    } catch {
      toast.error(t("failed"))
      return false
    }
  }

  const stop = async () => {
    if (await act((pet) => pet.stopSource(source))) toast.success(t("stopped", { name }))
  }

  return (
    <article
      className="my-2 max-w-full rounded-lg border border-border/60 bg-muted/30 px-3 py-2"
      data-testid="pet-delivery-card"
      data-source={source.kind}
    >
      <header className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate" title={name}>
          {t(`from.${source.kind}`, { name })}
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className="size-6" aria-label={t("menu")}>
              <MoreHorizontalIcon className="size-3.5" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void act((pet) => pet.openSource(source))}>
              {t("open", { name })}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => void stop()}>
              {t("stop", { name })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      {title ? <p className="mt-1 text-sm font-medium wrap-anywhere">{title}</p> : null}
      <p className="mt-1 text-sm whitespace-pre-wrap wrap-anywhere">{text}</p>
      {truncated ? <p className="mt-1 text-xs text-muted-foreground">{t("truncated")}</p> : null}
      {link ? (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          title={link}
          className="mt-1.5 inline-flex max-w-full items-center gap-1 text-xs text-primary hover:underline"
        >
          <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
          {t("link")}
        </a>
      ) : null}
    </article>
  )
}
