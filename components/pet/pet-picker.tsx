"use client"

// The pet pick (ADR-0273 §1): the person picks the agent that is their pet,
// either one they already have or a new one from the built-in pet template.
// Settings → Pet shows it when there is no pet yet and when the person
// changes pets; the pet card shows it on its first open (P1 WP4).
//
// Picking writes `petState.characterId` and gives the pet its conversation
// (`lib/pet/conversation.ts`); the caller hears the result through `onPicked`.

import { useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { SparklesIcon, UsersIcon } from "lucide-react"

import { CharacterPicker } from "@/components/chat/character-picker"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { choosePet, createPetFromTemplate, type PetConversationReady } from "@/lib/pet/conversation"
import {
  PET_NAME_MAX_CHARS,
  PET_TEMPLATE_AVATAR_COLOR,
  PET_TEMPLATE_AVATAR_EMOJI,
} from "@/lib/pet/template"

export interface PetPickerProps {
  /** The pet is set and has its conversation. */
  onPicked?: (result: PetConversationReady) => void
}

type Busy = "template" | "existing" | null

export function PetPicker({ onPicked }: PetPickerProps) {
  const t = useTranslations("pet.picker")
  const [name, setName] = useState("")
  const [busy, setBusy] = useState<Busy>(null)
  const [agentsOpen, setAgentsOpen] = useState(false)

  const run = async (kind: Exclude<Busy, null>, pick: () => Promise<PetConversationReady>) => {
    setBusy(kind)
    try {
      // Not `onPicked?.(await pick())`: an absent callback would skip the pick.
      const result = await pick()
      onPicked?.(result)
    } catch (error) {
      toast.error(t("failed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setBusy(null)
    }
  }

  const createFromTemplate = (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    void run("template", () =>
      createPetFromTemplate(name, {
        defaultName: t("template.defaultName"),
        description: t("template.agentDescription"),
      })
    )
  }

  return (
    <div data-testid="pet-picker" className="space-y-3">
      <p className="text-sm text-pretty text-muted-foreground">{t("intro")}</p>

      <form
        onSubmit={createFromTemplate}
        className="space-y-3 rounded-lg border border-border/70 p-3"
        data-testid="pet-picker-template"
        aria-labelledby="pet-picker-template-title"
      >
        <div className="flex items-start gap-3">
          <AvatarBadge
            subject={{
              name: name.trim() || t("template.defaultName"),
              avatarColor: PET_TEMPLATE_AVATAR_COLOR,
              avatarEmoji: PET_TEMPLATE_AVATAR_EMOJI,
            }}
            size={36}
            textClassName="text-base"
          />
          <div className="min-w-0 space-y-0.5">
            <h4
              id="pet-picker-template-title"
              className="flex items-center gap-1.5 text-sm font-medium"
            >
              <SparklesIcon aria-hidden className="size-3.5 text-muted-foreground" />
              {t("template.title")}
            </h4>
            <p className="text-xs text-pretty text-muted-foreground">{t("template.description")}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-40 flex-1 space-y-1">
            <Label htmlFor="pet-picker-name" className="text-xs">
              {t("template.nameLabel")}
            </Label>
            <Input
              id="pet-picker-name"
              value={name}
              placeholder={t("template.defaultName")}
              maxLength={PET_NAME_MAX_CHARS}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
              disabled={busy !== null}
            />
          </div>
          <Button type="submit" size="sm" disabled={busy !== null} data-testid="pet-picker-create">
            {busy === "template" ? t("template.creating") : t("template.create")}
          </Button>
        </div>
      </form>

      <section
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 p-3"
        aria-labelledby="pet-picker-existing-title"
      >
        <div className="min-w-0 space-y-0.5">
          <h4
            id="pet-picker-existing-title"
            className="flex items-center gap-1.5 text-sm font-medium"
          >
            <UsersIcon aria-hidden className="size-3.5 text-muted-foreground" />
            {t("existing.title")}
          </h4>
          <p className="text-xs text-pretty text-muted-foreground">{t("existing.description")}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null}
          onClick={() => setAgentsOpen(true)}
          data-testid="pet-picker-choose"
        >
          {busy === "existing" ? t("existing.choosing") : t("existing.choose")}
        </Button>
      </section>

      <CharacterPicker
        open={agentsOpen}
        onOpenChange={setAgentsOpen}
        onPick={(character) => {
          setAgentsOpen(false)
          void run("existing", () => choosePet(character.id))
        }}
      />
    </div>
  )
}

export default PetPicker
