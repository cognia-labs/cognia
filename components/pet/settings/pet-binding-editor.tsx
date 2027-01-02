// Per-Character pet looks: species and skin overrides. When a Character is the
// pet (ADR-0273), its binding is what the figure wears.
//
// Reads through `listPetBindingsWithCharacters` (one query, one loading
// state) instead of the raw character table, so pack characters and variants
// appear the way the rest of the app names them. Every write reports its
// failure, and clearing a character's whole binding asks first: it drops the
// species and the skin together.

"use client"

import { useLayoutEffect, useRef, useState } from "react"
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
  ComboboxTrigger,
} from "@/components/ui/combobox"
import { InputGroupAddon, InputGroupButton } from "@/components/ui/input-group"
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
import { usePetSettingsView } from "@/lib/pet/settings"
import { petAccountIdFrom } from "@/lib/pet/bones/account-id"
import { generateBones } from "@/lib/pet/bones/generate"
import { migrateLegacyPetBinding } from "@/lib/pet/binding/resolve-skin"
import { petSkinAssetKey } from "@/lib/pet/skin-governance"
import { ALL_PET_SPECIES } from "@/lib/pet/skins/species-traits"
import type {
  PetCharacterBinding,
  PetSkinSelection,
  PetSpecies,
} from "@cognia/plugin-contract/types/pet/index"
import { Skeleton } from "@/components/ui/skeleton"

import { PetBindingStyle } from "./pet-binding-style"

const INHERIT = "__inherit__"
const GLOBAL_SPECIES = "__global__"

interface SkinOption {
  key: string
  label: string
  skin?: PetSkinSelection
}

function skinOption(label: string, skin?: PetSkinSelection): SkinOption {
  return { key: skin ? petSkinAssetKey(skin) : INHERIT, label, skin }
}

function SkinPicker({
  name,
  binding,
  options,
  disabled,
  onSelect,
}: {
  name: string
  binding: PetCharacterBinding | undefined
  options: SkinOption[]
  disabled: boolean
  onSelect: (skin: PetSkinSelection | undefined) => void
}) {
  const t = useTranslations("pet.binding")
  const [query, setQuery] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (query === null && input.current?.matches(":focus")) input.current.select()
  }, [query])
  const skin = binding && migrateLegacyPetBinding(binding).skin
  const key = skin ? petSkinAssetKey(skin) : INHERIT
  const selected = options.find((item) => item.key === key) ?? skinOption(t("missingSkin"), skin)
  const search = query?.trim().toLocaleLowerCase()
  const matches = search
    ? options.filter(({ label }) => label.toLocaleLowerCase().includes(search))
    : options

  return (
    <Combobox<SkinOption>
      disabled={disabled}
      items={options}
      filteredItems={matches}
      value={selected}
      isItemEqualToValue={(a, b) => a.key === b.key}
      itemToStringLabel={(option) => option.label}
      itemToStringValue={(option) => option.key}
      inputValue={query ?? selected.label}
      onInputValueChange={(value, details) => {
        if (details.reason === "input-change") setQuery(value)
      }}
      onOpenChange={(open) => setQuery((current) => (open ? (current ?? "") : null))}
      onValueChange={(option, details) => {
        if (option && details.reason === "item-press") onSelect(option.skin)
      }}
    >
      <ComboboxInput
        ref={input}
        aria-label={t("skinFor", { name })}
        className="min-w-48"
        showTrigger={false}
        placeholder={selected.label}
        onFocus={(event) => event.currentTarget.select()}
      >
        <InputGroupAddon align="inline-end">
          <InputGroupButton size="icon-xs" variant="ghost" asChild disabled={disabled}>
            <ComboboxTrigger aria-label={t("showSkins", { name })} />
          </InputGroupButton>
        </InputGroupAddon>
      </ComboboxInput>
      <ComboboxContent>
        <ComboboxEmpty>{t("noMatches")}</ComboboxEmpty>
        <ComboboxList>
          {(item: SkinOption) => (
            <ComboboxItem key={item.key} value={item}>
              {item.label}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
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
  const accountId = usePetSettingsView(petAccountIdFrom)
  const bones = accountId ? generateBones(accountId) : null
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
  const options = [
    skinOption(t("binding.inheritAppearance")),
    skinOption(t("binding.useSvg"), { skinId: "svg" }),
    ...models.map(({ id, name }) =>
      skinOption(t("binding.live2dOption", { name }), { skinId: "live2d", modelId: id })
    ),
    ...packs.map(({ id, displayName }) =>
      skinOption(t("binding.spriteOption", { name: displayName }), {
        skinId: "sprite-v2",
        packId: id,
      })
    ),
    ...mediaPacks.map(({ id, displayName }) =>
      skinOption(t("binding.mediaOption", { name: displayName }), { skinId: "media", packId: id })
    ),
  ]
  const byCharacter = new Map(bindings.map((binding) => [binding.characterId, binding]))

  const track = async (characterId: string, write: () => Promise<unknown>) => {
    setPending((prev) => new Set(prev).add(characterId))
    try {
      await write()
      return true
    } catch {
      toast.error(t("binding.saveFailed"))
      return false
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
    if (
      !next.species &&
      !next.eyes &&
      !next.hat &&
      !next.bodyType &&
      !next.palette &&
      !next.skin &&
      !next.live2dModelId
    ) {
      return track(characterId, () => deletePetBinding(characterId))
    }
    return track(characterId, () => upsertPetBinding(next))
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

                <SkinPicker
                  name={character.name}
                  binding={binding}
                  options={options}
                  disabled={busy}
                  onSelect={(skin) => save(character.id, { skin, live2dModelId: undefined })}
                />
                <div className="flex items-center gap-2">
                  {bones ? (
                    <PetBindingStyle
                      name={character.name}
                      bones={bones}
                      binding={binding}
                      disabled={busy}
                      onSave={(override) => save(character.id, override)}
                    />
                  ) : null}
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
                </div>
              </ItemActions>
            </Item>
          </div>
        )
      })}
    </ItemGroup>
  )
}
