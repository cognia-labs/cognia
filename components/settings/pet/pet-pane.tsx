"use client"

/**
 * Settings → Pet → Pet (ADR-0273 §1, §2, §13): who the pet is and its one
 * conversation. With no pet yet it is the pick (an existing agent, or a new
 * one from the built-in pet template). With a pet it shows the agent, opens
 * the pet conversation, links to the agent's editor, changes pets (the old
 * conversation stays behind as an ordinary one) and clears the conversation.
 *
 * Main window only, like the rest of the local panes: it reads `petState`.
 */

import { useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  MessageCircleIcon,
  PawPrintIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react"

import { PetConversationClearDialog } from "@/components/pet/pet-conversation-clear-dialog"
import { PetPicker } from "@/components/pet/pet-picker"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { agentHref } from "@/lib/agents/routes"
import { resolveCharacterById } from "@/lib/db/characters"
import { getPetState } from "@/lib/db/pet"
import { openPetConversation } from "@/lib/pet/open-conversation"

export function PetPane() {
  const t = useTranslations("settings.pet.petPane")
  const tConversation = useTranslations("pet.conversation")
  const router = useRouter()
  const state = useLiveQuery(() => getPetState(), [])
  const characterId = state?.characterId ?? null
  const character = useLiveQuery(
    async () => (characterId ? ((await resolveCharacterById(characterId)) ?? null) : null),
    [characterId]
  )
  const [changing, setChanging] = useState(false)
  const [clearOpen, setClearOpen] = useState(false)
  const [opening, setOpening] = useState(false)

  const loading = state === undefined || (characterId !== null && character === undefined)

  const openConversation = async () => {
    setOpening(true)
    try {
      await openPetConversation({ navigate: router.push })
    } catch (error) {
      toast.error(tConversation("openFailed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setOpening(false)
    }
  }

  return (
    <div data-testid="pet-pet-pane">
      <SettingsStack>
        <SettingsBlock
          settingId="pet-agent"
          icon={<PawPrintIcon />}
          title={t("title")}
          description={t("description")}
        >
          {loading ? (
            <div className="space-y-2" aria-label={t("loading")} role="status">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </div>
          ) : !characterId ? (
            <PetPicker />
          ) : changing ? (
            <div className="space-y-3" data-testid="pet-pane-changing">
              <p className="text-xs text-pretty text-muted-foreground">{t("changeHint")}</p>
              <PetPicker onPicked={() => setChanging(false)} />
              <Button size="sm" variant="ghost" onClick={() => setChanging(false)}>
                {t("keep", { name: character?.name ?? "" })}
              </Button>
            </div>
          ) : !character ? (
            <div className="space-y-3" data-testid="pet-pane-missing">
              <Alert>
                <AlertDescription>{t("missing")}</AlertDescription>
              </Alert>
              <PetPicker />
            </div>
          ) : (
            <div className="space-y-3" data-testid="pet-pane-current">
              <div className="flex items-start gap-3">
                <AvatarBadge
                  subject={{
                    name: character.name,
                    avatarColor: character.avatarColor,
                    avatarEmoji: character.avatarEmoji,
                    avatarImageUrl: character.avatarImage?.webDataUrl,
                  }}
                  size={40}
                  textClassName="text-lg"
                />
                <div className="min-w-0 space-y-0.5">
                  <p className="truncate text-sm font-medium" data-testid="pet-pane-name">
                    {character.name}
                  </p>
                  {character.description ? (
                    <p className="text-xs text-pretty text-muted-foreground">
                      {character.description}
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  onClick={() => void openConversation()}
                  disabled={opening}
                  data-testid="pet-pane-open"
                >
                  <MessageCircleIcon aria-hidden />
                  {t("openConversation")}
                </Button>
                <Button size="sm" variant="outline" asChild>
                  <Link href={agentHref(character.id, "edit")} data-testid="pet-pane-edit">
                    <PencilIcon aria-hidden />
                    {t("editAgent")}
                  </Link>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setChanging(true)}
                  data-testid="pet-pane-change"
                >
                  <RefreshCwIcon aria-hidden />
                  {t("change")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive"
                  onClick={() => setClearOpen(true)}
                  disabled={!state?.conversationId}
                  data-testid="pet-pane-clear"
                >
                  <Trash2Icon aria-hidden />
                  {t("clear")}
                </Button>
              </div>
              {clearOpen ? (
                <PetConversationClearDialog
                  open
                  onOpenChange={setClearOpen}
                  petName={character.name}
                />
              ) : null}
            </div>
          )}
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}

export default PetPane
