"use client"

import { useState, type ReactElement } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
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
import { listPetBindingsWithCharacters } from "@/lib/db/pet"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { resolveCharacterSkinSelection } from "@/lib/pet/binding/resolve-skin"
import { removePetSkinAsset } from "@/lib/pet/settings-sync"
import type { PetSettings, PetSkinSelection } from "@cognia/plugin-contract/types/pet/index"

interface DeleteProps {
  name: string
  selection: Exclude<PetSkinSelection, { skinId: "svg" }>
  settings: PetSettings
  remove(): Promise<void>
}

export function PetAssetDeleteDialog({
  children,
  ...props
}: DeleteProps & { children: ReactElement }) {
  const [scope, setScope] = useState<DatabaseScopeSnapshot>()
  return (
    <AlertDialog
      open={Boolean(scope)}
      onOpenChange={(open) => setScope(open ? captureDatabaseScope() : undefined)}
    >
      <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>
      {scope && <DeleteContent {...props} scope={scope} close={() => setScope(undefined)} />}
    </AlertDialog>
  )
}

function DeleteContent({
  name,
  selection,
  settings,
  remove,
  scope,
  close,
}: DeleteProps & { scope: DatabaseScopeSnapshot; close(): void }) {
  const t = useTranslations("settings.pet.deleteAsset")
  const data = useLiveQuery(() => listPetBindingsWithCharacters().catch(() => null), [])
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const matches = (pick: PetSkinSelection) =>
    selection.skinId === "live2d"
      ? pick.skinId === "live2d" && pick.modelId === selection.modelId
      : pick.skinId === selection.skinId && pick.packId === selection.packId
  const isDefault = matches(resolveCharacterSkinSelection(settings, null))
  const byCharacter = new Map(data?.bindings.map((binding) => [binding.characterId, binding]))
  const affected = data?.characters.filter((character) =>
    matches(resolveCharacterSkinSelection(settings, byCharacter.get(character.id)))
  )
  async function confirm() {
    setPending(true)
    try {
      await removePetSkinAsset(remove, scope)
      close()
    } catch {
      setFailed(true)
      setPending(false)
    }
  }

  return (
    <AlertDialogContent
      onEscapeKeyDown={(event) => {
        if (pending) event.preventDefault()
      }}
    >
      <AlertDialogHeader>
        <AlertDialogTitle className="break-all">{t("title", { name })}</AlertDialogTitle>
        <AlertDialogDescription>
          {isDefault ? t("default") : t("description")}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {data === undefined && <p role="status">{t("loading")}</p>}
      {affected && (
        <div className="space-y-2 text-sm">
          <p>{t("affected", { count: affected.length })}</p>
          {affected.length > 0 && (
            <ul className="max-h-48 list-disc overflow-auto pl-5">
              {affected.map((character) => (
                <li key={character.id} className="break-all">
                  {character.name}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {(data === null || failed) && (
        <p role="alert" className="text-sm text-destructive">
          {t("failed")}
        </p>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending}>{t("cancel")}</AlertDialogCancel>
        <AlertDialogAction
          variant="destructive"
          disabled={!data || pending}
          onClick={(event) => {
            event.preventDefault()
            void confirm()
          }}
        >
          {t("confirm")}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  )
}
