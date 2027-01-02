"use client"

import { useState } from "react"
import Image from "next/image"
import { Download } from "lucide-react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Item, ItemActions, ItemContent, ItemTitle, ItemGroup } from "@/components/ui/item"
import { addPetMediaPack, deletePetMediaPack, listPetMediaPacks } from "@/lib/db/pet-media-packs"
import {
  BUILTIN_MEDIA_PACKS,
  type BundledMediaPack,
  readBundledMediaPack,
  resolveBundledMediaPack,
  mediaPackUrl,
  extractMediaPackZip,
  importMediaPack,
  MediaPackImportError,
  type MediaPackImportErrorCode,
} from "@/lib/pet/media-packs/import"
import { prepareMediaPackForDesktop } from "@/lib/pet/media-packs/prepare"
import {
  usePetSkinIntent,
  type PetAppearancePatch,
  type PetInstallResult,
} from "@/hooks/pet/use-pet-skin-intent"
import { PetAssetDeleteDialog } from "./pet-asset-delete-dialog"
import type { PetSettings } from "@cognia/plugin-contract/types/pet/index"

export function PetMediaPackManager({
  settings,
  onPatch,
}: {
  settings: PetSettings
  onPatch: PetAppearancePatch
}) {
  const t = useTranslations("settings.pet.mediaPack")
  const packs = useLiveQuery(() => listPetMediaPacks(), [], [])
  const { beginImport, select } = usePetSkinIntent(settings, onPatch)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<
    PetInstallResult | MediaPackImportErrorCode | "alreadyInstalled" | "storage"
  >()
  const installed = status === "installed" || status === "stored"
  async function install(source: FileList | BundledMediaPack | null) {
    if (!source || ("length" in source && !source.length)) return
    const intent = beginImport()
    setBusy(true)
    setStatus(undefined)
    try {
      const archive =
        !("archive" in source) && source.length === 1 && /\.zip$/i.test(source[0].name)
          ? source[0]
          : undefined
      const bundled = archive ? await resolveBundledMediaPack(archive) : undefined
      if (bundled && packs.some((row) => row.id === bundled.id)) {
        setStatus("alreadyInstalled")
        return
      }
      const prepared = await prepareMediaPackForDesktop(
        "archive" in source
          ? await readBundledMediaPack(source)
          : await importMediaPack(
              archive
                ? await extractMediaPackZip(archive)
                : Array.from(source, (file) => ({
                    path: file.webkitRelativePath || file.name,
                    blob: file,
                  }))
            ),
        undefined,
        intent.scope
      )
      intent.scope.assertActive()
      const asset = bundled ? { ...prepared, id: bundled.id } : prepared
      try {
        await addPetMediaPack(asset)
      } catch {
        setStatus("storage")
        return
      }
      setStatus(await intent.apply({ skinId: "media", activeMediaPackId: asset.id }))
    } catch (error) {
      setStatus(error instanceof MediaPackImportError ? error.code : "invalid")
    } finally {
      setBusy(false)
    }
  }
  return (
    <FieldGroup>
      {BUILTIN_MEDIA_PACKS.map((pack) => (
        <Item key={pack.id} variant="outline" className="flex-wrap bg-muted/20">
          <Image src={`/pets/${pack.folder}/${pack.cover}`} alt="" width={72} height={72} />
          <ItemContent>
            <ItemTitle>{pack.displayName}</ItemTitle>
            <FieldDescription>{t("bundledHelp")}</FieldDescription>
          </ItemContent>
          <ItemActions className="flex-wrap">
            {!packs.some((row) => row.id === pack.id) && (
              <Button type="button" size="sm" disabled={busy} onClick={() => void install(pack)}>
                {t("bundled", { name: pack.displayName })}
              </Button>
            )}
            <Button asChild variant="outline" size="icon-sm">
              <a
                href={mediaPackUrl(pack)}
                download={pack.archive}
                aria-label={t("packDownload", { name: pack.displayName })}
              >
                <Download aria-hidden />
              </a>
            </Button>
          </ItemActions>
        </Item>
      ))}
      <Field>
        <FieldLabel htmlFor="pet-media-zip">{t("importZip")}</FieldLabel>
        <Input
          id="pet-media-zip"
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          onChange={(event) => {
            void install(event.currentTarget.files)
            event.currentTarget.value = ""
          }}
        />
        <FieldLabel htmlFor="pet-media-folder">{t("importFolder")}</FieldLabel>
        <Input
          id="pet-media-folder"
          type="file"
          multiple
          {...{ webkitdirectory: "" }}
          disabled={busy}
          onChange={(event) => {
            void install(event.currentTarget.files)
            event.currentTarget.value = ""
          }}
        />
        <FieldDescription>{busy ? t("importing") : t("hint")}</FieldDescription>
        {status && (
          <Alert
            variant={installed ? "default" : "destructive"}
            role={installed ? "status" : "alert"}
          >
            <AlertDescription>
              {installed || status === "applyFailed" ? t(status) : t(`errors.${status}`)}
            </AlertDescription>
          </Alert>
        )}
      </Field>
      {!packs.length && <FieldDescription>{t("empty")}</FieldDescription>}
      <ItemGroup>
        {packs.map((pack) => (
          <Item key={pack.id} className="px-0">
            <ItemContent>
              <ItemTitle>{pack.displayName}</ItemTitle>
              <FieldDescription>
                {pack.clipCount === undefined
                  ? t("size", { size: (pack.totalBytes / 1024 / 1024).toFixed(1) })
                  : t("details", {
                      count: pack.clipCount,
                      size: (pack.totalBytes / 1024 / 1024).toFixed(1),
                    })}
              </FieldDescription>
            </ItemContent>
            <ItemActions>
              <Button
                type="button"
                size="sm"
                disabled={settings.skinId === "media" && settings.activeMediaPackId === pack.id}
                onClick={() => void select({ skinId: "media", activeMediaPackId: pack.id })}
              >
                {settings.skinId === "media" && settings.activeMediaPackId === pack.id
                  ? t("active")
                  : t("activate")}
              </Button>
              <PetAssetDeleteDialog
                name={pack.displayName}
                selection={{ skinId: "media", packId: pack.id }}
                settings={settings}
                remove={() => deletePetMediaPack(pack.id)}
              >
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t("deleteNamed", { name: pack.displayName })}
                >
                  {t("delete")}
                </Button>
              </PetAssetDeleteDialog>
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
    </FieldGroup>
  )
}
