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
import {
  addPetSpritePack,
  deletePetSpritePack,
  getPetSpritePackStorageUsage,
  listPetSpritePacks,
} from "@/lib/db/pet-sprite-packs"
import { listSkills } from "@/lib/db/skills"
import {
  bareSpritesheetManifest,
  validateSpriteV2Import,
  SpriteV2ImportError,
  type SpriteV2ImportErrorCode,
} from "@/lib/pet/sprite-v2/import"
import { seedMainChat } from "@/lib/pet/chat/seed-main-chat"
import { buildHatchPetPrompt } from "@/lib/pet/hatch-prompt"
import { isTauri } from "@/lib/platform/detect"
import type { PetSettings } from "@/types/pet"

export interface PetSpritePackManagerProps {
  settings: PetSettings
  onPatch: (patch: Partial<PetSettings>) => void
}

async function readImageDimensions(image: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(image)
  try {
    return { width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

type SpriteImportStatus = "idle" | "installed" | "incomplete" | "invalid" | SpriteV2ImportErrorCode

/** Terminal error status → its translated alert message key under `spriteV2`. */
const IMPORT_ERROR_KEY: Partial<Record<SpriteImportStatus, string>> = {
  incomplete: "error.incomplete",
  invalid: "error.invalid",
  "bad-manifest": "error.badManifest",
  "bad-format": "error.badFormat",
  "too-large": "error.tooLarge",
  "already-installed": "error.alreadyInstalled",
  "bad-dimensions": "error.badDimensions",
}

export function PetSpritePackManager({ settings, onPatch }: PetSpritePackManagerProps) {
  const t = useTranslations("settings.pet.spriteV2")
  const router = useRouter()
  const packs = useLiveQuery(() => listPetSpritePacks(), [], [])
  // An atlas runs to 25 MiB. The model manager has shown its own footprint
  // since it shipped; this side had the accessor and no caller, so the larger
  // half of a pet's disk usage was never on screen.
  const usage = useLiveQuery(() => getPetSpritePackStorageUsage(), [packs], {
    packs: 0,
    totalBytes: 0,
  })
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
            skill.status !== "disabled" &&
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
    const selected = Array.from(files)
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
    const sheetOnly = !manifestFile

    setBusy(true)
    setStatus("idle")
    setImportedSheetOnly(sheetOnly)
    try {
      const existingIds = packs.map((pack) => pack.id)
      const manifest = manifestFile
        ? (JSON.parse(await manifestFile.text()) as unknown)
        : bareSpritesheetManifest({
            fileName: spritesheet.name,
            mimeType: spritesheet.type,
            existingIds,
            fallbackName: t("sheetFallbackName"),
            description: t("sheetDescription"),
          })
      const payload = await validateSpriteV2Import({
        manifest,
        spritesheet,
        readImageDimensions,
        existingIds,
      })
      const installed = await addPetSpritePack(payload)
      onPatch({ skinId: "sprite-v2", activeSpritePackId: installed.id })
      setStatus("installed")
    } catch (error) {
      setStatus(error instanceof SpriteV2ImportError ? error.code : "invalid")
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string) {
    await deletePetSpritePack(id)
    if (settings.activeSpritePackId === id) {
      onPatch({
        ...(settings.skinId === undefined || settings.skinId === "sprite-v2"
          ? { skinId: "svg" as const }
          : {}),
        activeSpritePackId: undefined,
      })
    }
  }

  async function openAgentTask() {
    setBusy(true)
    try {
      await seedMainChat(
        await buildHatchPetPrompt(concept, {
          defaultConcept: t("agentPrompt.defaultConcept"),
          instruction: t("agentPrompt.instruction"),
          concept: (brief) => t("agentPrompt.concept", { concept: brief }),
          qa: t("agentPrompt.qa"),
          outputFiles: t("agentPrompt.outputFiles"),
          scope: t("agentPrompt.scope"),
        })
      )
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
          accept="application/json,image/png,image/webp,.json,.png,.webp"
          disabled={busy}
          onChange={(event) => {
            if (event.currentTarget.files) void importFiles(event.currentTarget.files)
          }}
        />
        <FieldDescription>{t("importHint")}</FieldDescription>
        {status === "installed" ? (
          <Alert>
            <AlertDescription>{t("installed")}</AlertDescription>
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
            {t("storageUsage", { count: usage.packs, size: formatBytes(usage.totalBytes) })}
          </FieldDescription>
        )}
        {packs.length === 0 ? (
          <Empty className="py-6">
            <EmptyDescription>{t("empty")}</EmptyDescription>
          </Empty>
        ) : (
          <ItemGroup>
            {packs.map((pack) => {
              const active = settings.activeSpritePackId === pack.id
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
                      onClick={() => onPatch({ skinId: "sprite-v2", activeSpritePackId: pack.id })}
                    >
                      {active ? t("active") : t("activate")}
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("delete", { name: pack.displayName })}
                      onClick={() => void remove(pack.id)}
                    >
                      <Trash2Icon className="size-4" aria-hidden />
                    </Button>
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
