// Per-Character pet looks: species and skin overrides. When a Character is the
// pet (ADR-0273), its binding is what the figure wears.
//
// Reads through `listPetBindingsWithCharacters` (one query, one loading
// state) instead of the raw character table, so pack characters and variants
// appear the way the rest of the app names them. Every write reports its
// failure, and clearing a character's whole binding asks first: it drops the
// species and the skin together.

"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { UsersIcon } from "lucide-react"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemSeparator,
  ItemTitle,
} from "@/components/ui/item"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { deletePetBinding, listPetBindingsWithCharacters, upsertPetBinding } from "@/lib/db/pet"
import { listPetModels } from "@/lib/db/pet-models"
import { listPetSpritePacks } from "@/lib/db/pet-sprite-packs"
import { listPetMediaPacks } from "@/lib/db/pet-media-packs"
import { ALL_PET_SPECIES } from "@/lib/pet/skins/species-traits"
import type {
  PetCharacterBinding,
  PetSkinSelection,
  PetSpecies,
} from "@cognia/plugin-contract/types/pet/index"
import { Skeleton } from "@/components/ui/skeleton"

const INHERIT = "__inherit__"
const GLOBAL_SPECIES = "__global__"

function selectionValue(binding: PetCharacterBinding | undefined): string {
  if (binding?.skin?.skinId === "svg") return "svg"
  if (binding?.skin?.skinId === "live2d") return `live2d:${binding.skin.modelId}`
  if (binding?.skin?.skinId === "sprite-v2") return `sprite-v2:${binding.skin.packId}`
  if (binding?.skin?.skinId === "media") return `media:${binding.skin.packId}`
  return binding?.live2dModelId ? `live2d:${binding.live2dModelId}` : INHERIT
}

function parseSelection(value: string | null): PetSkinSelection | undefined {
  if (!value || value === INHERIT) return undefined
  if (value === "svg") return { skinId: "svg" }
  if (value.startsWith("live2d:")) return { skinId: "live2d", modelId: value.slice(7) }
  if (value.startsWith("sprite-v2:")) return { skinId: "sprite-v2", packId: value.slice(10) }
  if (value.startsWith("media:")) return { skinId: "media", packId: value.slice(6) }
  return undefined
}

/** The editor's own loading state, shaped like its rows. */
function PetBindingSkeleton({ label }: { label: string }) {
  return (
    <div
      data-testid="pet-binding-loading"
      role="status"
      aria-busy="true"
      className="flex flex-col divide-y divide-border/60"
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} data-skeleton-item className="flex items-center gap-3 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-2/5" />
            <Skeleton className="h-3 w-3/5" />
          </div>
          <Skeleton className="h-8 w-32 shrink-0" />
        </div>
      ))}
    </div>
  )
}

export function PetBindingEditor() {
  const t = useTranslations("pet")
  const data = useLiveQuery(() => listPetBindingsWithCharacters(), [])
  const models = useLiveQuery(() => listPetModels(), [])
  const packs = useLiveQuery(() => listPetSpritePacks(), [])
  const mediaPacks = useLiveQuery(() => listPetMediaPacks(), [])
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())

  if (
    data === undefined ||
    models === undefined ||
    packs === undefined ||
    mediaPacks === undefined
  ) {
    return <PetBindingSkeleton label={t("binding.loading")} />
  }

  const { characters, bindings } = data
  const byCharacter = new Map(bindings.map((binding) => [binding.characterId, binding]))

  const track = async (characterId: string, write: () => Promise<unknown>) => {
    setPending((prev) => new Set(prev).add(characterId))
    try {
      await write()
    } catch {
      toast.error(t("binding.saveFailed"))
    } finally {
      setPending((prev) => {
        const next = new Set(prev)
        next.delete(characterId)
        return next
      })
    }
  }

  const save = (characterId: string, patch: Partial<PetCharacterBinding>) => {
    const current = byCharacter.get(characterId)
    const next: PetCharacterBinding = {
      ...current,
      ...patch,
      characterId,
      updatedAt: new Date().toISOString(),
    }
    // Nothing left to override: the binding goes rather than lingering empty.
    if (!next.species && !next.eyes && !next.hat && !next.bodyType && !next.palette && !next.skin) {
      void track(characterId, () => deletePetBinding(characterId))
      return
    }
    void track(characterId, () => upsertPetBinding(next))
  }

  const clear = (characterId: string, name: string) =>
    void track(characterId, async () => {
      await deletePetBinding(characterId)
      toast.success(t("binding.cleared", { name }))
    })

  if (characters.length === 0) {
    return (
      <Empty data-testid="pet-binding-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <UsersIcon />
          </EmptyMedia>
          <EmptyDescription>{t("binding.empty")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return (
    <ItemGroup data-testid="pet-binding">
      {characters.map((character, index) => {
        const binding = byCharacter.get(character.id)
        const busy = pending.has(character.id)
        const skinValue = selectionValue(binding)
        const skinLabel =
          skinValue === INHERIT
            ? t("binding.inheritAppearance")
            : skinValue === "svg"
              ? t("binding.useSvg")
              : (models.find((model) => `live2d:${model.id}` === skinValue)?.name ??
                packs.find((pack) => `sprite-v2:${pack.id}` === skinValue)?.displayName ??
                mediaPacks.find((pack) => `media:${pack.id}` === skinValue)?.displayName ??
                t("binding.inheritAppearance"))

        return (
          <div key={character.id} className="contents">
            {index > 0 ? <ItemSeparator /> : null}
            <Item data-character={character.id} className="px-0">
              <ItemContent className="min-w-32">
                <ItemTitle className="truncate">{character.name}</ItemTitle>
              </ItemContent>
              <ItemActions className="w-full flex-wrap @xl/pet-pane:w-auto">
                <Select
                  disabled={busy}
                  value={binding?.species ?? GLOBAL_SPECIES}
                  onValueChange={(species) =>
                    save(character.id, {
                      species: species === GLOBAL_SPECIES ? undefined : (species as PetSpecies),
                    })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    className="min-w-40"
                    aria-label={t("binding.speciesFor", { name: character.name })}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={GLOBAL_SPECIES}>{t("binding.useGlobal")}</SelectItem>
                      {ALL_PET_SPECIES.map((species) => (
                        <SelectItem key={species} value={species}>
                          {t(`species.${species}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>

                <Combobox
                  disabled={busy}
                  value={skinValue}
                  onValueChange={(value: string | null) =>
                    save(character.id, {
                      skin: parseSelection(value),
                      live2dModelId: undefined,
                    })
                  }
                >
                  <ComboboxInput
                    aria-label={t("binding.skinFor", { name: character.name })}
                    placeholder={skinLabel}
                    className="min-w-48"
                  />
                  <ComboboxContent>
                    <ComboboxList>
                      <ComboboxEmpty>{t("binding.inheritAppearance")}</ComboboxEmpty>
                      <ComboboxItem value={INHERIT}>{t("binding.inheritAppearance")}</ComboboxItem>
                      <ComboboxItem value="svg">{t("binding.useSvg")}</ComboboxItem>
                      {models.map((model) => (
                        <ComboboxItem key={model.id} value={`live2d:${model.id}`}>
                          {t("binding.live2dOption", { name: model.name })}
                        </ComboboxItem>
                      ))}
                      {packs.map((pack) => (
                        <ComboboxItem key={pack.id} value={`sprite-v2:${pack.id}`}>
                          {t("binding.spriteOption", { name: pack.displayName })}
                        </ComboboxItem>
                      ))}
                      {mediaPacks.map((pack) => (
                        <ComboboxItem key={pack.id} value={`media:${pack.id}`}>
                          {t("binding.mediaOption", { name: pack.displayName })}
                        </ComboboxItem>
                      ))}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
                {binding ? (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button size="sm" variant="ghost" disabled={busy}>
                        {t("binding.clear")}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>
                          {t("binding.clearConfirm.title", { name: character.name })}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          {t("binding.clearConfirm.description")}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>{t("binding.clearConfirm.cancel")}</AlertDialogCancel>
                        <AlertDialogAction
                          variant="destructive"
                          onClick={() => clear(character.id, character.name)}
                        >
                          {t("binding.clearConfirm.confirm")}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                ) : null}
              </ItemActions>
            </Item>
          </div>
        )
      })}
    </ItemGroup>
  )
}
