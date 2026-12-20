"use client"

import { useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  BrushIcon,
  FocusIcon,
  Loader2Icon,
  HeartPulseIcon,
  MessageCircleIcon,
  MonitorIcon,
  PawPrintIcon,
  RotateCcwIcon,
  SettingsIcon,
  SparklesIcon,
  Volume2Icon,
} from "lucide-react"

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
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { FieldDescription } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { CapabilityGate } from "@/components/platform/capability-gate"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { useActiveLive2dModel } from "@/hooks/pet/use-active-live2d-model"
import { useActiveSpritePack } from "@/hooks/pet/use-active-sprite-pack"
import { usePet } from "@/hooks/pet/use-pet"
import { resetPet } from "@/lib/db/pet"
import { toPetAssetDiagnostics } from "@/lib/pet/live2d/compatibility-diagnostics"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import { usePetSettingsView } from "@/lib/pet/settings"
import { destroyPetWindow } from "@/lib/tauri/pet-window"
import { openDesktopPetWindow } from "@/lib/pet/commands"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetAssetDiagnostic,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"

import { PetRenderer } from "../pet-renderer"
import { resolveEffectiveSkinSelection } from "../skins/resolve-effective-skin"
import { PetAppearanceControls } from "./pet-appearance-controls"
import { PetCareControls } from "./pet-care-controls"
import { PetCarePauseControls } from "./pet-care-pause-controls"
import { PetFocusControls } from "./pet-focus-controls"
import { PetCosmeticControls } from "./pet-cosmetic-controls"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { PetDesktopControls } from "./pet-desktop-controls"
import { PetInteractionControls } from "./pet-interaction-controls"
import { PetLive2dLookControls } from "./pet-live2d-look-controls"
import { PetSkinStatus } from "./pet-skin-status"
import { PetSoundControls } from "./pet-sound-controls"
import { PetTwinAwarenessControls } from "./pet-twin-awareness-controls"

/**
 * The single owner for every persisted pet-customization capability. Both the
 * console and Settings render this workspace so features cannot drift between
 * the two entry points.
 */
export function PetCustomizationWorkspace() {
  const t = useTranslations("settings.pet")
  const tc = useTranslations("pet.customize")
  const settings = usePetSettingsView((s) => s)
  const pet: PetSettings = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  // Merged into the PERSISTED record under the cross-window lock, never into
  // this render's copy: the desktop overlay writes its resting position from
  // its own window, and `save` replaces `petSettings` whole.
  const patch = (next: Partial<PetSettings>) =>
    void updatePetSettings((latest) => ({ ...latest, ...next }))

  /**
   * Turning the whole subsystem off has to take the desktop window with it.
   *
   * The master switch only ever wrote `enabled: false`, while
   * `destroyPetWindow` lived on the separate desktop-overlay toggle. Disabling
   * from here unmounted the controller and the cross-window bridge but left
   * the always-on-top sprite sitting on the desktop, frozen and unresponsive,
   * with no visible way to get rid of it. The nested desktop intent is cleared
   * too. Explicitly enabling the pet summons its independent window again.
   */
  const setPetEnabled = (enabled: boolean) => {
    if (enabled) {
      void openDesktopPetWindow()
      return
    }
    void destroyPetWindow()
    void updatePetSettings((latest) => ({
      ...latest,
      enabled,
      desktopPet: { ...(latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY), enabled: false },
    }))
  }

  // Reset wipes every pet table; it used to run with no sign it had finished
  // or failed. Rendered in both the console and Settings → Pet, so the
  // feedback lives here rather than in either host.
  const [resetting, setResetting] = useState(false)
  const reset = async () => {
    setResetting(true)
    try {
      await resetPet()
      toast.success(t("reset.done"))
    } catch {
      toast.error(t("reset.failed"))
    } finally {
      setResetting(false)
    }
  }

  const { profile, view } = usePet()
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
  const assetKey =
    pet.skinId === "live2d" && modelId
      ? `live2d:${modelId}`
      : pet.skinId === "sprite-v2" && activeSpritePack?.id
        ? `sprite-v2:${activeSpritePack.id}`
        : pet.skinId === "media" && pet.activeMediaPackId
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
  const skinId = pet.skinId ?? "svg"

  return (
    <div
      data-testid="pet-customization-workspace"
      className="@container/pet-customization grid min-w-0 gap-6 @5xl/pet-customization:grid-cols-[minmax(0,1fr)_18rem]"
    >
      <SettingsStack className="min-w-0">
        <SettingsBlock
          settingId="pet-enabled"
          icon={<PawPrintIcon />}
          title={t("enabled.label")}
          description={t("enabled.description")}
          // The master switch is the block itself: a row repeating the block's
          // own title and description under it said everything twice.
          action={
            <Switch
              id="pet-enabled"
              aria-label={t("enabled.label")}
              checked={pet.enabled}
              onCheckedChange={setPetEnabled}
            />
          }
          contentClassName="mt-0"
        >
          {null}
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-look"
          icon={<BrushIcon />}
          title={tc("look.title")}
          description={
            skinId === "live2d"
              ? tc("look.descriptionLive2d")
              : skinId === "media"
                ? tc("look.descriptionMedia")
                : skinId === "sprite-v2"
                  ? tc("look.descriptionSprite")
                  : tc("look.description")
          }
        >
          {skinId === "live2d" ? (
            <PetLive2dLookControls pet={pet} />
          ) : skinId === "media" ? (
            <FieldDescription>{tc("look.mediaManagedBelow")}</FieldDescription>
          ) : skinId === "sprite-v2" ? (
            <FieldDescription>{tc("look.spriteManagedBelow")}</FieldDescription>
          ) : (
            <PetCosmeticControls />
          )}
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-appearance"
          icon={<SettingsIcon />}
          title={tc("appearance.title")}
          description={tc("appearance.description")}
        >
          <PetAppearanceControls pet={pet} patch={patch} />
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-focus"
          icon={<FocusIcon />}
          title={tc("focus.title")}
          description={tc("focus.description")}
        >
          <PetFocusControls profile={profile} />
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-interaction"
          icon={<MessageCircleIcon />}
          title={tc("interaction.title")}
          description={tc("interaction.description")}
        >
          <PetInteractionControls pet={pet} patch={patch} />
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-sound"
          icon={<Volume2Icon />}
          title={tc("sound.title")}
          description={tc("sound.description")}
        >
          <PetSoundControls pet={pet} patch={patch} />
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-care"
          icon={<HeartPulseIcon />}
          title={tc("care.title")}
          description={tc("care.description")}
        >
          <PetCareControls pet={pet} patch={patch} />
          <PetCarePauseControls profile={profile} />
        </SettingsBlock>

        <SettingsBlock
          settingId="pet-twin-awareness"
          icon={<SparklesIcon />}
          title={t("twinAwareness.title")}
          description={t("twinAwareness.description")}
        >
          <PetTwinAwarenessControls pet={pet} patch={patch} />
        </SettingsBlock>

        <CapabilityGate profiles={["desktop"]}>
          <SettingsBlock
            settingId="pet-desktop"
            icon={<MonitorIcon />}
            title={tc("desktop.title")}
            description={tc("desktop.description")}
          >
            <PetDesktopControls pet={pet} patch={patch} />
          </SettingsBlock>
        </CapabilityGate>

        <SettingsBlock
          settingId="pet-reset"
          icon={<RotateCcwIcon />}
          title={t("reset.label")}
          description={t("reset.description")}
          action={
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={resetting}
                  aria-busy={resetting || undefined}
                >
                  {resetting ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
                  {t("reset.action")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("reset.confirmTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>{t("reset.confirmDescription")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("reset.cancel")}</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={() => void reset()}>
                    {t("reset.confirm")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          }
        >
          <FieldDescription>{t("reset.profileScope")}</FieldDescription>
        </SettingsBlock>
      </SettingsStack>

      <aside className="order-first min-w-0 @5xl/pet-customization:order-last">
        <div className="flex min-h-56 flex-col gap-4 @5xl/pet-customization:sticky @5xl/pet-customization:top-0">
          <div className="flex flex-1 items-center justify-center rounded-xl bg-muted/30 p-5">
            {profile && view ? (
              <PetRenderer
                bones={view.effectiveBones}
                stage={profile.stage}
                state="idle"
                size={176}
                skinId={skinResolution.selection.skinId}
                selection={skinResolution.selection}
                renderPriority="configuration"
                lowPower={pet.lowPower}
                flavor={profile.evolutionFlavor}
              />
            ) : (
              <Empty className="border-0 p-4">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <PawPrintIcon />
                  </EmptyMedia>
                  <EmptyDescription>{tc("preview.unavailable")}</EmptyDescription>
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
        </div>
      </aside>
    </div>
  )
}
