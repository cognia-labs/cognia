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
import { PetMotionPreview } from "./pet-motion-preview"
import { petSkinAssetKey } from "@/lib/pet/skin-governance"
import { PetAppearanceControls } from "@/components/pet/settings/pet-appearance-controls"
import { PetBindingEditor } from "@/components/pet/settings/pet-binding-editor"
import { PetLive2dLookControls } from "@/components/pet/settings/pet-live2d-look-controls"
import { PetSkinStatus } from "@/components/pet/settings/pet-skin-status"
import { usePetReducedMotion } from "@/hooks/pet/use-pet-reduced-motion"
import { usePetLook } from "@/hooks/pet/use-pet-look"
import { usePetSettingsView } from "@/lib/pet/settings"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import { settingsHref } from "@/lib/settings/deep-link"
import { DEFAULT_PET_SETTINGS, type PetSettings } from "@cognia/plugin-contract/types/pet/index"

export function PetAppearancePane() {
  const t = useTranslations("settings.pet.appearance")
  const settings = usePetSettingsView((s) => s)
  const pet: PetSettings = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  // Merged into the PERSISTED record under the cross-window lock, never into
  // this render's copy: the figure writes its resting position from its own
  // window, and a write replaces `petSettings` whole.
  const patch = (next: Partial<PetSettings>) =>
    updatePetSettings((latest) => ({ ...latest, ...next }))

  const {
    look,
    preferred,
    requestedSkinId,
    diagnostics: selectionDiagnostics,
    overridden,
  } = usePetLook(settings)
  const reducedMotion = usePetReducedMotion(pet.motion)
  const runtime = getPetSkinRuntime()
  useSyncExternalStore(runtime.subscribe, runtime.snapshotRevision, runtime.snapshotRevision)
  const assetKey = preferred.skinId === "svg" ? undefined : petSkinAssetKey(preferred)
  const effectiveSkinId = look?.selection.skinId ?? "svg"
  const previewFailure = assetKey ? runtime.assetDiagnostic(assetKey) : undefined
  const overlayFailure = assetKey ? runtime.overlayDiagnostic(assetKey) : undefined
  const diagnostics = [...selectionDiagnostics]
  if (previewFailure) diagnostics.push(previewFailure)
  if (overlayFailure && overlayFailure.code !== previewFailure?.code)
    diagnostics.push(overlayFailure)

  return (
    <div className="@container/pet-appearance min-w-0">
      <div
        data-testid="pet-appearance-pane"
        className="grid min-w-0 gap-6 @4xl/pet-appearance:grid-cols-[minmax(0,1fr)_19rem]"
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

          {pet.skinId === "live2d" ? (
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
          <div className="flex min-h-56 flex-col gap-4 @4xl/pet-appearance:sticky @4xl/pet-appearance:top-0 @4xl/pet-appearance:max-h-[80dvh] @4xl/pet-appearance:overflow-y-auto">
            <div
              data-testid="pet-appearance-preview"
              className="flex flex-1 items-start justify-center rounded-xl bg-muted/30 p-4"
            >
              {look ? (
                <PetMotionPreview
                  key={`${petSkinAssetKey(look.selection)}-${reducedMotion}`}
                  look={look}
                  reducedMotion={reducedMotion}
                  lowPower={pet.lowPower}
                  motionPreference={pet.motion}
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
            <p className="text-sm font-medium">
              {overridden ? t("preview.override") : t("preview.default")}
            </p>
            <PetSkinStatus
              requestedSkinId={requestedSkinId}
              effectiveSkinId={effectiveSkinId}
              previewSkinId={
                previewFailure
                  ? "svg"
                  : assetKey && runtime.hasRenderedAsset(assetKey)
                    ? effectiveSkinId
                    : undefined
              }
              overlaySkinId={
                overlayFailure
                  ? "svg"
                  : assetKey && runtime.hasOverlayRenderedAsset(assetKey)
                    ? effectiveSkinId
                    : undefined
              }
              diagnostics={diagnostics}
              onRetry={
                assetKey && diagnostics.some((item) => item.recoverable)
                  ? () => runtime.retryAssetEverywhere(assetKey)
                  : undefined
              }
            />
            <FieldDescription>{t("preview.hint")}</FieldDescription>
          </div>
        </aside>
      </div>
    </div>
  )
}
