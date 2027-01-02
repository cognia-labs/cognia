"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { formatBytes } from "@/lib/agent/utils"
import { SparklesIcon, Trash2Icon } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription } from "@/components/ui/empty"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
  FieldTitle,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { Textarea } from "@/components/ui/textarea"
import { deletePetSpritePack, listPetSpritePacks } from "@/lib/db/pet-sprite-packs"
import { listSkills } from "@/lib/db/skills"
import {
  spriteFilesFromZip,
  SpriteV2ImportError,
  type SpriteV2ImportErrorCode,
} from "@/lib/pet/sprite-v2/import"
import { installSpritePack } from "@/lib/pet/sprite-v2/install"
import { seedHatchChat } from "@/lib/pet/hatch/seed-hatch-chat"
import { rememberHatchSession } from "@/lib/pet/hatch/hatch-sessions"
import { buildHatchPetPrompt } from "@/lib/pet/hatch-prompt"
import { isTauri } from "@/lib/platform/detect"
import {
  usePetSkinIntent,
  type PetAppearancePatch,
  type PetInstallResult,
} from "@/hooks/pet/use-pet-skin-intent"
import { PetAssetDeleteDialog } from "./pet-asset-delete-dialog"
import type { PetSettings } from "@cognia/plugin-contract/types/pet/index"

export interface PetSpritePackManagerProps {
  settings: PetSettings
  onPatch: PetAppearancePatch
}

type SpriteImportStatus =
  "idle" | PetInstallResult | "incomplete" | "invalid" | SpriteV2ImportErrorCode

/** Terminal error status → its translated alert message key under `spriteV2`. */
const IMPORT_ERROR_KEY: Partial<Record<SpriteImportStatus, string>> = {
  incomplete: "error.incomplete",
  invalid: "error.invalid",
  "bad-manifest": "error.badManifest",
  "bad-format": "error.badFormat",
  "too-large": "error.tooLarge",
  "already-installed": "error.alreadyInstalled",
  "bad-dimensions": "error.badDimensions",
  storage: "error.storage",
}

export function PetSpritePackManager({ settings, onPatch }: PetSpritePackManagerProps) {
  const t = useTranslations("settings.pet.spriteV2")
  const router = useRouter()
  const packs = useLiveQuery(() => listPetSpritePacks(), [], [])
  const { beginImport, select } = usePetSkinIntent(settings, onPatch)
  const totalBytes = packs.reduce((sum, pack) => sum + pack.totalBytes, 0)
  const [concept, setConcept] = useState("")
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<SpriteImportStatus>("idle")
  // A lone sprite sheet (no pet.json) can only be a 1536×1872 v1 pet, so its
  // size error names that size instead of a manifest version.
  const [importedSheetOnly, setImportedSheetOnly] = useState(false)
  const [hatchSkillDetected, setHatchSkillDetected] = useState<boolean | null>(null)
  const desktop = isTauri()

  useEffect(() => {
    if (!desktop) return
    let cancelled = false
    void listSkills()
      .then((skills) => {
        if (cancelled) return
        const found = skills.some(
          (skill) =>
            (skill.status === "enabled" || skill.status === undefined) &&
            (skill.slug?.toLowerCase() === "hatch-pet" || skill.name?.toLowerCase() === "hatch-pet")
        )
        setHatchSkillDetected(found)
      })
      .catch(() => {
        if (!cancelled) setHatchSkillDetected(null)
      })
    return () => {
      cancelled = true
    }
  }, [desktop])

  async function importFiles(files: FileList | File[]) {
    const intent = beginImport()
    setBusy(true)
    setStatus("idle")
    try {
      const selected =
        files.length === 1 && /\.zip$/i.test(files[0].name)
          ? await spriteFilesFromZip(files[0])
          : Array.from(files)
      const manifestFile = selected.find((file) => file.name.toLowerCase() === "pet.json")
      const images = selected.filter((file) => /\.(?:png|webp)$/i.test(file.name))
      // A package is pet.json plus its spritesheet; without pet.json, exactly one
      // image is a bare sheet (how ChatGPT web takes and returns a pet).
      const spritesheet = manifestFile
        ? images.find((file) => /^spritesheet\.(?:png|webp)$/i.test(file.name))
        : images.length === 1 && selected.length === 1
          ? images[0]
          : undefined
      if (!spritesheet) {
        setStatus("incomplete")
        return
      }
      setImportedSheetOnly(!manifestFile)
      const installed = await installSpritePack(
        {
          ...(manifestFile ? { manifestText: await manifestFile.text() } : {}),
          spritesheet,
          sheetLabels: { fallbackName: t("sheetFallbackName"), description: t("sheetDescription") },
          existingIds: packs.map((pack) => pack.id),
        },
        intent.scope
      )
      setStatus(await intent.apply({ skinId: "sprite-v2", activeSpritePackId: installed.id }))
    } catch (error) {
      setStatus(error instanceof SpriteV2ImportError ? error.code : "invalid")
    } finally {
      setBusy(false)
    }
  }

  async function openAgentTask() {
    setBusy(true)
    try {
      const sessionId = await seedHatchChat(
        await buildHatchPetPrompt(concept, {
          defaultConcept: t("agentPrompt.defaultConcept"),
          instruction: t("agentPrompt.instruction"),
          concept: (brief) => t("agentPrompt.concept", { concept: brief }),
          qa: t("agentPrompt.qa"),
          outputFiles: t("agentPrompt.outputFiles"),
          scope: t("agentPrompt.scope"),
        })
      )
      // The chat offers to import what the agent hatches (ADR-0058).
      rememberHatchSession(sessionId)
      router.push("/")
    } finally {
      setBusy(false)
    }
  }

  const errorMessageKey =
    status === "bad-dimensions" && importedSheetOnly
      ? "error.badSheetDimensions"
      : IMPORT_ERROR_KEY[status]

  return (
    <FieldGroup data-testid="pet-sprite-pack-manager">
      {desktop && (
        <Field>
          <FieldTitle className="gap-2">
            <SparklesIcon className="size-4" aria-hidden /> {t("createTitle")}
          </FieldTitle>
          <FieldDescription>{t("createDescription")}</FieldDescription>
          {hatchSkillDetected === true ? (
            <FieldDescription role="status" data-testid="pet-hatch-skill-status">
              {t("hatchSkillReady")}
            </FieldDescription>
          ) : hatchSkillDetected === false ? (
            <FieldDescription
              role="status"
              data-testid="pet-hatch-skill-status"
              className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            >
              {t("hatchSkillMissing")}
            </FieldDescription>
          ) : null}
          <FieldLabel htmlFor="pet-sprite-concept">{t("conceptLabel")}</FieldLabel>
          <Textarea
            id="pet-sprite-concept"
            value={concept}
            onChange={(event) => setConcept(event.target.value)}
            placeholder={t("conceptPlaceholder")}
            rows={3}
          />
          <Button type="button" size="sm" onClick={() => void openAgentTask()} disabled={busy}>
            {t("create")}
          </Button>
        </Field>
      )}

      <FieldSeparator />
      <Field>
        <FieldLabel htmlFor="pet-sprite-import">{t("import")}</FieldLabel>
        <Input
          id="pet-sprite-import"
          type="file"
          multiple
          accept="application/zip,application/json,image/png,image/webp,.zip,.json,.png,.webp"
          disabled={busy}
          onChange={(event) => {
            if (event.currentTarget.files?.length)
              void importFiles(Array.from(event.currentTarget.files))
            event.currentTarget.value = ""
          }}
        />
        <FieldDescription>{t("importHint")}</FieldDescription>
        {status === "installed" || status === "stored" || status === "applyFailed" ? (
          <Alert
            variant={status === "applyFailed" ? "destructive" : "default"}
            role={status === "applyFailed" ? "alert" : "status"}
          >
            <AlertDescription>{t(status)}</AlertDescription>
          </Alert>
        ) : null}
        {errorMessageKey && (
          <Alert variant="destructive">
            <AlertDescription>{t(errorMessageKey)}</AlertDescription>
          </Alert>
        )}
      </Field>

      <FieldSeparator />
      <Field>
        {packs.length > 0 && (
          <FieldDescription className="text-right">
            {t("storageUsage", { count: packs.length, size: formatBytes(totalBytes) })}
          </FieldDescription>
        )}
        {packs.length === 0 ? (
          <Empty className="py-6">
            <EmptyDescription>{t("empty")}</EmptyDescription>
          </Empty>
        ) : (
          <ItemGroup>
            {packs.map((pack) => {
              const active =
                settings.skinId === "sprite-v2" && settings.activeSpritePackId === pack.id
              return (
                <Item key={pack.id} className="min-w-0 px-0">
                  <ItemContent className="min-w-0">
                    <ItemTitle className="max-w-full truncate">{pack.displayName}</ItemTitle>
                    {pack.description ? (
                      <ItemDescription>{pack.description}</ItemDescription>
                    ) : null}
                  </ItemContent>
                  <ItemActions className="shrink-0">
                    <Button
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "outline"}
                      onClick={() =>
                        void select({ skinId: "sprite-v2", activeSpritePackId: pack.id })
                      }
                    >
                      {active ? t("active") : t("activate")}
                    </Button>
                    <PetAssetDeleteDialog
                      name={pack.displayName}
                      selection={{ skinId: "sprite-v2", packId: pack.id }}
                      settings={settings}
                      remove={() => deletePetSpritePack(pack.id)}
                    >
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t("delete", { name: pack.displayName })}
                      >
                        <Trash2Icon className="size-4" aria-hidden />
                      </Button>
                    </PetAssetDeleteDialog>
                  </ItemActions>
                </Item>
              )
            })}
          </ItemGroup>
        )}
      </Field>
    </FieldGroup>
  )
}
