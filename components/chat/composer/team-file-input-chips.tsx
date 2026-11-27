"use client"

/**
 * The team files the next message brings (ADR-0262 S6): one chip per file,
 * staged by the `+` menu's picker or Files' "Use in chat". The Host that runs
 * the turn fetches each into the working folder before the agent starts.
 *
 * In the context chip row beside the attachments, read through
 * `useComposerSessionId` like its neighbours.
 */

import { useTranslations } from "next-intl"
import { CloudIcon, XIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  useComposerTeamInputs,
  useComposerTeamInputsStore,
} from "@/stores/chat/composer-team-inputs-store"

import { useComposerSessionId } from "./composer-session-context"

export function TeamFileInputChips() {
  const t = useTranslations("chat.composer.teamFiles")
  const composerSessionId = useComposerSessionId()
  const inputs = useComposerTeamInputs(composerSessionId)
  const remove = useComposerTeamInputsStore((state) => state.remove)

  if (inputs.length === 0) return null
  return (
    <>
      {inputs.map((input) => {
        const name = input.path.split("/").at(-1) ?? input.path
        return (
          <Surface
            key={`${input.workspaceId}\u0000${input.path}`}
            className="flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs"
            title={t("chipTitle", { workspace: input.workspaceName, path: input.path })}
            data-testid="composer-team-file-chip"
          >
            <CloudIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
            <span className="max-w-[min(200px,calc(100vw-8rem))] truncate">{name}</span>
            <span className="max-w-24 shrink-0 truncate text-muted-foreground">
              {input.workspaceName}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("remove", { name })}
              onClick={() => remove(composerSessionId, input.workspaceId, input.path)}
              className="size-5 opacity-60 transition-opacity hover:opacity-100"
              data-testid="composer-team-file-remove"
            >
              <XIcon className="size-3" />
            </Button>
          </Surface>
        )
      })}
    </>
  )
}
