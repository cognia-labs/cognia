"use client"

/**
 * The welcome's "Character" row in More (ADR-0270 §6, §7): which character
 * the conversation the first message starts will be, read from the welcome
 * draft. Empty, it offers to choose one; chosen, it names the character,
 * opens the picker again to change it, and can clear it.
 */

import { UserRoundIcon, XIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { AvatarBadge } from "@/components/shared/avatar-badge"
import { cn } from "@/lib/utils"
import { useCharacter } from "@/lib/data-hooks/context"
import { clearWelcomeCharacter } from "@/hooks/chat/use-pick-welcome-character"
import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"

const ROW_BUTTON =
  "flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors hover:bg-muted/60 hover:text-foreground"

export function WelcomeCharacterControl({ onChoose }: { onChoose: () => void }) {
  const t = useTranslations("chat.empty")
  const characterId = useNewChatDraftStore((s) => s.draft.characterId)
  const character = useCharacter(characterId)

  if (!characterId) {
    return (
      <button
        type="button"
        onClick={onChoose}
        data-testid="welcome-character-entry"
        className={cn(ROW_BUTTON, "text-muted-foreground")}
      >
        <UserRoundIcon aria-hidden className="size-3.5" />
        {t("characterEntry")}
      </button>
    )
  }

  // A character that no longer resolves still shows as chosen until it is
  // cleared or changed; the first send reports a missing character itself.
  const name = character?.name ?? characterId
  return (
    <div className="flex min-w-0 items-center gap-0.5" data-testid="welcome-character-chosen">
      <button
        type="button"
        onClick={onChoose}
        aria-label={t("characterChange", { name })}
        data-testid="welcome-character-entry"
        data-character-id={characterId}
        className={cn(ROW_BUTTON, "font-medium text-foreground")}
      >
        {character ? (
          <AvatarBadge
            subject={{ ...character, avatarImageUrl: character.avatarImage?.webDataUrl }}
            size={16}
          />
        ) : (
          <UserRoundIcon aria-hidden className="size-3.5" />
        )}
        <span className="truncate">{name}</span>
      </button>
      <button
        type="button"
        onClick={clearWelcomeCharacter}
        aria-label={t("characterClear", { name })}
        data-testid="welcome-character-clear"
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>
    </div>
  )
}
