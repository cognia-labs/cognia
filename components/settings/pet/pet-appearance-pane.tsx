"use client"

/**
 * Settings → Pet → Appearance (ADR-0273 §13): the skin the pet wears (the
 * built-in mascot, Live2D models, sprite and media packs, the official pet,
 * `$hatch-pet`), how it moves, each Character's own look, and where its files
 * are backed up. A live preview
 * draws exactly what the figure window draws (`usePetLook`), with the skin
 * status and its diagnostics under it.
 *
 * Main window only: it reads the account database.
 */

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import Link from "next/link"
import { ArchiveIcon, BrushIcon, PawPrintIcon, UsersIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { FieldDescription } from "@/components/ui/field"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { PetRenderer } from "@/components/pet/pet-renderer"
import { resolveEffectiveSkinSelection } from "@/components/pet/skins/resolve-effective-skin"
import { PetAppearanceControls } from "@/components/pet/settings/pet-appearance-controls"
import { PetBindingEditor } from "@/components/pet/settings/pet-binding-editor"
import { PetLive2dLookControls } from "@/components/pet/settings/pet-live2d-look-controls"
import { PetSkinStatus } from "@/components/pet/settings/pet-skin-status"
import { useActiveLive2dModel } from "@/hooks/pet/use-active-live2d-model"
import { useActiveSpritePack } from "@/hooks/pet/use-active-sprite-pack"
import { usePetLook } from "@/hooks/pet/use-pet-look"
import { toPetAssetDiagnostics } from "@/lib/pet/live2d/compatibility-diagnostics"
import { usePetSettingsView } from "@/lib/pet/settings"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import { settingsHref } from "@/lib/settings/deep-link"
import {
  DEFAULT_PET_SETTINGS,
  type PetAssetDiagnostic,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"

export function PetAppearancePane() {
  const t = useTranslations("settings.pet.appearance")
  const settings = usePetSettingsView((s) => s)
  const pet: PetSettings = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  // Merged into the PERSISTED record under the cross-window lock, never into
  // this render's copy: the figure writes its resting position from its own
  // window, and a write replaces `petSettings` whole.
  const patch = (next: Partial<PetSettings>) =>
    void updatePetSettings((latest) => ({ ...latest, ...next }))

  const { look } = usePetLook(settings)
  const { modelId, row: activeModel, coreReady } = useActiveLive2dModel(pet)
  const { row: activeSpritePack } = useActiveSpritePack(pet)
  const skinResolution = resolveEffectiveSkinSelection(
    pet.skinId,
    {
      coreReady,
      hasActiveModel: Boolean(modelId),
      modelReady: activeModel?.compatibility?.status !== "invalid",
      hasActiveSpritePack: Boolean(activeSpritePack),
    },
    { modelId, packId: activeSpritePack?.id, mediaPackId: pet.activeMediaPackId }
  )
  const runtime = getPetSkinRuntime()
  useSyncExternalStore(runtime.subscribe, runtime.snapshotRevision, runtime.snapshotRevision)
  const skinId = pet.skinId ?? "svg"
  const assetKey =
    skinId === "live2d" && modelId
      ? `live2d:${modelId}`
      : skinId === "sprite-v2" && activeSpritePack?.id
        ? `sprite-v2:${activeSpritePack.id}`
        : skinId === "media" && pet.activeMediaPackId
          ? `media:${pet.activeMediaPackId}`
          : undefined
  const diagnostics: PetAssetDiagnostic[] = [
    ...skinResolution.diagnostics,
    ...(activeModel?.compatibility
      ? toPetAssetDiagnostics(activeModel.compatibility.diagnostics)
      : []),
  ]
  const runtimeDiagnostic = assetKey ? runtime.assetDiagnostic(assetKey) : undefined
  if (runtimeDiagnostic) diagnostics.push(runtimeDiagnostic)

  return (
    <div
      data-testid="pet-appearance-pane"
      className="@container/pet-appearance grid min-w-0 gap-6 @4xl/pet-appearance:grid-cols-[minmax(0,1fr)_16rem]"
    >
      <SettingsStack className="min-w-0">
        <SettingsBlock
          settingId="pet-skin"
          icon={<BrushIcon />}
          title={t("skin.title")}
          description={t("skin.description")}
        >
          <PetAppearanceControls pet={pet} patch={patch} />
        </SettingsBlock>

        {skinId === "live2d" ? (
          <SettingsBlock
            settingId="pet-live2d-look"
            icon={<PawPrintIcon />}
            title={t("live2dLook.title")}
            description={t("live2dLook.description")}
          >
            <PetLive2dLookControls pet={pet} />
          </SettingsBlock>
        ) : null}

        <SettingsBlock
          settingId="pet-binding"
          icon={<UsersIcon />}
          title={t("binding.title")}
          description={t("binding.description")}
        >
          <PetBindingEditor />
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-backup"
          icon={<ArchiveIcon />}
          title={t("backup.title")}
          description={t("backup.description")}
        >
          <Button asChild size="sm" variant="outline">
            <Link href={settingsHref("data", { params: { dataTab: "backup" } })}>
              {t("backup.action")}
            </Link>
          </Button>
        </SettingsBlock>
      </SettingsStack>

      <aside className="order-first min-w-0 @4xl/pet-appearance:order-last">
        <div className="flex min-h-56 flex-col gap-4 @4xl/pet-appearance:sticky @4xl/pet-appearance:top-0">
          <div
            data-testid="pet-appearance-preview"
            className="flex flex-1 items-center justify-center rounded-xl bg-muted/30 p-5"
          >
            {look ? (
              <PetRenderer
                bones={look.bones}
                state="idle"
                size={176}
                skinId={skinResolution.selection.skinId}
                selection={skinResolution.selection}
                renderPriority="configuration"
                lowPower={pet.lowPower}
              />
            ) : (
              <Empty className="border-0 p-4">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <PawPrintIcon />
                  </EmptyMedia>
                  <EmptyDescription>{t("preview.unavailable")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>
          <PetSkinStatus
            requestedSkinId={skinId}
            effectiveSkinId={skinResolution.selection.skinId}
            diagnostics={diagnostics}
            onRetry={runtimeDiagnostic && assetKey ? () => runtime.retryAsset(assetKey) : undefined}
          />
          <FieldDescription>{t("preview.hint")}</FieldDescription>
        </div>
      </aside>
    </div>
  )
}
