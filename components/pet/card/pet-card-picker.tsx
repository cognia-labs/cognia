"use client"

// The pet card with no pet (ADR-0273 G1): pick the agent that lives on the
// desktop, here in the card. The choices and the pick run in the main window
// (it holds the agents and creates the pet conversation); this is the same
// two-way choice as Settings → Pet (`components/pet/pet-picker.tsx`): create
// one from the template, or use an agent you already have.

import { useEffect, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { SparklesIcon } from "lucide-react"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { petCardFailureOf, type CardBridge } from "@/lib/pet/card/bridge"
import type { PetCardPetChoice, PetCardPickerOption } from "@/lib/pet/card/protocol"
import { PET_TEMPLATE_AVATAR_COLOR, PET_TEMPLATE_AVATAR_EMOJI } from "@/lib/pet/template"

export interface PetCardPickerProps {
  request: CardBridge["request"]
  /** The pick landed: take a fresh snapshot. */
  onPicked: () => void
}

type PickerLoad =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; characters: PetCardPickerOption[] }

export function PetCardPicker({ request, onPicked }: PetCardPickerProps) {
  const t = useTranslations("pet.card.picker")
  const tPicker = useTranslations("pet.picker")
  const [load, setLoad] = useState<PickerLoad>({ status: "loading" })
  const [attempt, setAttempt] = useState(0)
  const [name, setName] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    let cancelled = false
    void request("pickerOptions", {}).then(
      (options) => {
        if (!cancelled) setLoad({ status: "ready", characters: options.characters })
      },
      () => {
        if (!cancelled) setLoad({ status: "failed" })
      }
    )
    return () => {
      cancelled = true
    }
  }, [request, attempt])

  const pick = async (key: string, choice: PetCardPetChoice) => {
    if (busy) return
    setBusy(key)
    setError(false)
    try {
      await request("choosePet", { choice })
      onPicked()
    } catch (failure) {
      if (petCardFailureOf(failure) !== "disposed") setError(true)
    } finally {
      setBusy(null)
    }
  }

  const createFromTemplate = (event: FormEvent) => {
    event.preventDefault()
    void pick("template", { template: { name } })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3" data-testid="pet-card-picker">
      <p className="text-sm text-pretty text-muted-foreground">{tPicker("intro")}</p>
      <form
        onSubmit={createFromTemplate}
        className="space-y-2 rounded-lg border border-border/70 p-3"
        data-testid="pet-card-picker-template"
      >
        <div className="flex items-center gap-2">
          <AvatarBadge
            subject={{
              name: name.trim() || tPicker("template.defaultName"),
              avatarColor: PET_TEMPLATE_AVATAR_COLOR,
              avatarEmoji: PET_TEMPLATE_AVATAR_EMOJI,
            }}
            size={28}
            textClassName="text-sm"
          />
          <span className="flex items-center gap-1 text-sm font-medium">
            <SparklesIcon className="size-3.5" aria-hidden />
            {tPicker("template.title")}
          </span>
        </div>
        <Label htmlFor="pet-card-template-name" className="sr-only">
          {tPicker("template.nameLabel")}
        </Label>
        <div className="flex gap-2">
          <Input
            id="pet-card-template-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={tPicker("template.defaultName")}
            maxLength={120}
            className="h-8 text-sm"
          />
          <Button
            type="submit"
            size="sm"
            disabled={busy !== null}
            data-testid="pet-card-picker-create"
          >
            {busy === "template" ? tPicker("template.creating") : tPicker("template.create")}
          </Button>
        </div>
      </form>

      <div className="flex min-h-0 flex-1 flex-col gap-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">{t("existing")}</h3>
        {load.status === "loading" ? (
          <p className="text-xs text-muted-foreground" data-testid="pet-card-picker-loading">
            {t("loading")}
          </p>
        ) : load.status === "failed" ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{t("loadFailed")}</span>
            <Button size="sm" variant="ghost" onClick={() => setAttempt((value) => value + 1)}>
              {t("retry")}
            </Button>
          </div>
        ) : load.characters.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("none")}</p>
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <ul className="space-y-1" data-testid="pet-card-picker-list">
              {load.characters.map((character) => (
                <li key={character.characterId}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50"
                    disabled={busy !== null}
                    onClick={() =>
                      void pick(character.characterId, { characterId: character.characterId })
                    }
                    data-testid={`pet-card-picker-option-${character.characterId}`}
                  >
                    <AvatarBadge
                      subject={{
                        name: character.name,
                        avatarColor: character.avatarColor,
                        ...(character.avatarEmoji ? { avatarEmoji: character.avatarEmoji } : {}),
                      }}
                      size={24}
                      textClassName="text-xs"
                    />
                    <span className="min-w-0 truncate">{character.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
      </div>
      {error ? (
        <p className="text-xs text-destructive" role="alert" data-testid="pet-card-picker-error">
          {tPicker("failed")}
        </p>
      ) : null}
    </div>
  )
}
