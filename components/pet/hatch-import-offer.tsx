"use client"

// The pet's offer under a hatch conversation (ADR-0058): the pet module's
// contribution to `chat.footer`. When the agent that "Create with an agent"
// started has finished and its last reply names the `pet.json` and sprite
// sheet it produced, this offers to import them as the pet's look in one click,
// through the same importer the appearance settings use. It shows nothing in
// any other conversation, off the desktop, or while the agent is still working.

import { useMemo, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"
import { PawPrintIcon } from "lucide-react"
import type { UIMessage } from "ai"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import type { ModuleSlotProps } from "@/lib/modules/manifest-types"
import { messageTypedText } from "@/lib/chat/message-share"
import { usePetSkinIntent } from "@/hooks/pet/use-pet-skin-intent"
import { getPetState } from "@/lib/db/pet"
import { bindCurrentPetSpritePack } from "@/lib/db/pet-sprite-packs"
import { usePetSettingsView } from "@/lib/pet/settings"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { isTauri } from "@/lib/platform/detect"
import { petSettingsHref } from "@/lib/pet/settings-panes"
import { findHatchOutput } from "@/lib/pet/hatch/hatch-output"
import {
  hatchSessionRecord,
  markHatchImported,
  type HatchSessionRecord,
} from "@/lib/pet/hatch/hatch-sessions"
import {
  HatchImportError,
  importHatchOutput,
  type HatchImportFailure,
} from "@/lib/pet/hatch/import-hatch-output"
import { useChatStore } from "@/stores/chat/chat-store"

/** Importer refusal → its message under `settings.pet.spriteV2`, shared with the settings panel. */
const IMPORT_ERROR_KEY: Record<Exclude<HatchImportFailure["code"], "unreadable">, string> = {
  invalid: "error.invalid",
  "bad-manifest": "error.badManifest",
  "bad-format": "error.badFormat",
  "too-large": "error.tooLarge",
  "already-installed": "error.alreadyInstalled",
  "bad-dimensions": "error.badDimensions",
  storage: "error.storage",
}

interface HatchCharacter {
  id: string
  name: string
}

async function getHatchCharacter(): Promise<HatchCharacter | null> {
  const { characterId } = await getPetState()
  if (!characterId) return null
  const { resolveCharacterById } = await import("@/lib/db/characters")
  const character = await resolveCharacterById(characterId)
  return character ? { id: character.id, name: character.name } : null
}

type OfferState =
  | { kind: "ready" }
  | { kind: "importing" }
  | { kind: "installed"; name: string; applied: boolean; character?: HatchCharacter }
  | { kind: "failed"; failure: HatchImportFailure }

function lastAssistantMessage(messages: readonly UIMessage[] | undefined): UIMessage | null {
  if (!messages) return null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") return messages[index]!
  }
  return null
}

export default function PetHatchImportOffer({ context }: ModuleSlotProps) {
  const sessionId = typeof context?.sessionId === "string" ? context.sessionId : null
  // The pet and its hatch launcher are desktop-only (ADR-0058).
  if (!sessionId || !isTauri()) return null
  return <HatchSessionGate key={sessionId} sessionId={sessionId} />
}

function HatchSessionGate({ sessionId }: { sessionId: string }) {
  const record = useMemo(() => hatchSessionRecord(sessionId), [sessionId])
  return record ? <HatchImportOffer sessionId={sessionId} record={record} /> : null
}

function HatchImportOffer({
  sessionId,
  record,
}: {
  sessionId: string
  record: HatchSessionRecord
}) {
  const t = useTranslations("pet.hatchImport")
  const tSprite = useTranslations("settings.pet.spriteV2")
  const status = useChatStore((s) => s.sessions[sessionId]?.status ?? "idle")
  const last = useChatStore((s) => lastAssistantMessage(s.sessions[sessionId]?.messages))
  const output = useMemo(() => (last ? findHatchOutput(messageTypedText(last)) : null), [last])
  const [state, setState] = useState<OfferState>({ kind: "ready" })
  const character = useLiveQuery(getHatchCharacter, [])
  const settings = usePetSettingsView((s) => s?.petSettings ?? DEFAULT_PET_SETTINGS)
  const { beginImport } = usePetSkinIntent(settings, (patch) =>
    updatePetSettings((latest) => ({ ...latest, ...patch }))
  )

  if (!output) return null
  // Installed now, or by an earlier visit for these very files; a later reply
  // naming other files offers again.
  const installedName =
    state.kind === "installed"
      ? state.name
      : state.kind === "ready" && record.imported?.dir === output.dir
        ? record.imported.displayName
        : null
  // An agent still at work may yet rewrite the files; offer once it is done.
  if (installedName === null && state.kind === "ready" && status !== "idle") return null

  function activationFor(target?: HatchCharacter) {
    if (target)
      return async (packId: string) => {
        await bindCurrentPetSpritePack(target.id, packId)
        return true
      }
    const intent = beginImport()
    return async (packId: string) =>
      (await intent.apply({ skinId: "sprite-v2", activeSpritePackId: packId })) === "installed"
  }

  async function runImport(target?: HatchCharacter) {
    if (!output) return
    setState({ kind: "importing" })
    try {
      const installed = await importHatchOutput(
        output,
        {
          fallbackName: tSprite("sheetFallbackName"),
          description: tSprite("sheetDescription"),
        },
        { activate: activationFor(target) }
      )
      markHatchImported(sessionId, {
        dir: output.dir,
        packId: installed.id,
        displayName: installed.displayName,
      })
      setState({
        kind: "installed",
        name: installed.displayName,
        applied: installed.applied,
        character: target,
      })
    } catch (error) {
      setState({
        kind: "failed",
        failure: error instanceof HatchImportError ? error.failure : { code: "invalid" },
      })
    }
  }

  const appearanceHref = petSettingsHref("appearance")

  return (
    <Surface
      className="mt-2 flex w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
      data-testid="pet-hatch-import-offer"
    >
      <PawPrintIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {installedName !== null ? (
          <>
            <p role="status">
              {t("installed", { name: installedName })}
              {state.kind === "installed" && state.applied ? (
                <span className="block text-xs text-muted-foreground">
                  {state.character
                    ? t("characterApplied", { character: state.character.name })
                    : t("defaultApplied")}
                </span>
              ) : null}
            </p>
            {state.kind === "installed" && !state.applied ? (
              <p role="alert" className="text-xs text-destructive">
                {t("applyFailed")}
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p className="font-medium">{t("title")}</p>
            <p className="text-xs text-muted-foreground">{t("detail", { dir: output.dir })}</p>
          </>
        )}
        {state.kind === "failed" ? (
          <p role="alert" className="text-xs text-destructive">
            {state.failure.code === "unreadable"
              ? t("unreadable")
              : tSprite(IMPORT_ERROR_KEY[state.failure.code])}
          </p>
        ) : null}
      </div>
      {installedName !== null || state.kind === "failed" ? (
        <Button asChild size="sm" variant="ghost">
          <Link href={appearanceHref}>
            {t(installedName !== null ? "openAppearance" : "manual")}
          </Link>
        </Button>
      ) : null}
      {installedName === null && character ? (
        <Button
          size="sm"
          onClick={() => void runImport(character)}
          disabled={state.kind === "importing"}
          className="max-w-full"
        >
          <span className="truncate">{t("character", { character: character.name })}</span>
        </Button>
      ) : null}
      {installedName === null ? (
        <Button
          size="sm"
          variant={character ? "outline" : "default"}
          onClick={() => void runImport()}
          disabled={state.kind === "importing"}
          data-testid="pet-hatch-import"
        >
          {state.kind === "importing" ? t("importing") : t("import")}
        </Button>
      ) : null}
    </Surface>
  )
}
