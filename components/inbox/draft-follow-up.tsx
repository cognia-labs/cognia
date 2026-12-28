"use client"

/**
 * What approving a draft sets off besides sending it (`im.dispatch_task`): the
 * plan, shown with the decision, and what became of each step, shown while one
 * of them is undone.
 */

import type { ReactNode } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { briefGoalOf, uninvitedMembers } from "@/lib/connectors/draft-follow-up"
import { settleDraftFollowUp } from "@/lib/connectors/inbox-writes"
import { resolveCharacterById } from "@/lib/db/characters"
import type { ConnectorDraftPostApprovalAction, ConnectorDraftRow } from "@/lib/db/connector-types"
import { getByPlatformUser } from "@/lib/db/platform-identities"
import { getDb } from "@/lib/db/schema"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

interface Names {
  squad?: string
  character?: string
  /** The conversation it goes to, when it is not a new one. */
  chat?: string
  /** People by their platform id; an id nobody has written under stays an id. */
  people: ReadonlyMap<string, string>
}

async function readNames(action: ConnectorDraftPostApprovalAction): Promise<Names> {
  const { overridePatch, teamRun, pendingChat, createdChat } = action
  const squadId = teamRun?.teamId ?? overridePatch.squadId
  const { platform } = parseConversationKey(action.conversationKey)
  const ids = [...(pendingChat?.memberIds ?? []), ...uninvitedMembers(action)]
  const [squad, character, session, people] = await Promise.all([
    squadId ? getDb().agentTeams.get(squadId) : undefined,
    overridePatch.characterId ? resolveCharacterById(overridePatch.characterId) : undefined,
    getDb().sessions.get(createdChat?.sessionId ?? action.sessionId),
    Promise.all(
      [...new Set(ids)].map(async (id) => [id, await getByPlatformUser(platform, id)] as const)
    ),
  ])
  return {
    squad: squad?.name ?? squadId,
    character: character?.name ?? overridePatch.characterId,
    chat: session?.title,
    people: new Map(
      people.flatMap(([id, identity]) =>
        identity?.displayName ? [[id, identity.displayName] as const] : []
      )
    ),
  }
}

const NO_NAMES: Names = { people: new Map() }

function useNames(action: ConnectorDraftPostApprovalAction | undefined): Names {
  return useLiveQuery(
    async () => (action ? readNames(action).catch(() => NO_NAMES) : NO_NAMES),
    [action],
    NO_NAMES
  )
}

const nameAll = (ids: readonly string[], { people }: Names) => ids.map((id) => people.get(id) ?? id)

/** Everything an approval does besides sending the text, as the draft reads right now. */
export function DraftActionPlan({
  draft,
  segments,
}: {
  draft: ConnectorDraftRow
  /** The text as edited: a Squad gets exactly this as its task. */
  segments: readonly MessageSegment[]
}) {
  const t = useTranslations("inbox.draftFollowUp")
  const format = useFormatter()
  const action = draft.postApprovalAction
  const names = useNames(action)
  if (!action) return null
  const { pendingChat, overridePatch, teamRun } = action
  const invited = pendingChat?.memberIds ?? []
  return (
    <section
      className="space-y-1.5 rounded-md border bg-muted/40 px-3 py-2 text-xs"
      aria-label={t("planTitle")}
      data-testid="draft-action-plan"
    >
      <p className="font-medium">{t("planTitle")}</p>
      <ul className="list-disc space-y-1 ps-4 break-words text-muted-foreground">
        {pendingChat ? (
          <li>{t("createChat", { name: pendingChat.title })}</li>
        ) : names.chat ? (
          <li>{t("sendTo", { name: names.chat })}</li>
        ) : null}
        {invited.length > 0 ? (
          <li>
            {t("invite", {
              count: invited.length,
              people: format.list(nameAll(invited, names)),
            })}
          </li>
        ) : null}
        {names.squad && overridePatch.squadId ? (
          <li>{t("answerBySquad", { name: names.squad })}</li>
        ) : names.character ? (
          <li>{t("answerByCharacter", { name: names.character })}</li>
        ) : null}
        {teamRun ? (
          <li>
            {t("startSquad", { name: names.squad ?? teamRun.teamId })}
            <span className="mt-1 line-clamp-4 border-s-2 ps-2 whitespace-pre-wrap text-foreground">
              {briefGoalOf(action, segments)}
            </span>
          </li>
        ) : null}
      </ul>
    </section>
  )
}

const REASONS = ["not_ready", "team_not_found", "already_running"] as const
type KnownReason = (typeof REASONS)[number]
const isKnownReason = (reason: string | undefined): reason is KnownReason =>
  REASONS.includes(reason as KnownReason)

/**
 * What became of each step of an approved draft, with the two things a person
 * can do about the ones that did not work.
 */
export function DraftFollowUpStatus({
  draft,
  busy,
  disabledReason,
  onRunAction,
}: {
  draft: ConnectorDraftRow
  busy: boolean
  /** Why nothing can be done from here, when that is so. */
  disabledReason?: string
  onRunAction: (work: () => Promise<void>) => Promise<void>
}) {
  const t = useTranslations("inbox.draftFollowUp")
  const format = useFormatter()
  const action = draft.postApprovalAction
  const names = useNames(action)
  if (!action) return null
  const { pendingChat, createdChat, teamRun, lastReason, lastError } = action
  const missing = uninvitedMembers(action)
  const failed = action.status !== "completed"

  const settle = (decision: "retry" | "dismiss") =>
    void onRunAction(async () => {
      const done = await settleDraftFollowUp(draft.id, decision)
      if (decision === "dismiss") toast.success(t("dismissed"))
      else if (done) toast.success(t("finished"))
      else toast.warning(t("stillUndone"))
    })

  const step = (ok: boolean, text: ReactNode) => (
    <li className={ok ? "text-muted-foreground" : "text-destructive"}>{text}</li>
  )
  return (
    <div className="space-y-2">
      <ul className="list-disc space-y-1 ps-4 text-xs break-words">
        {pendingChat && createdChat
          ? step(true, t("chatCreated", { name: pendingChat.title }))
          : null}
        {step(true, t("briefSent"))}
        {missing.length > 0
          ? step(
              false,
              t("notInvited", {
                count: missing.length,
                people: format.list(nameAll(missing, names)),
              })
            )
          : null}
        {step(
          action.responderBoundAt !== undefined || !failed,
          action.responderBoundAt !== undefined || !failed
            ? t("responderSet")
            : t("responderNotSet")
        )}
        {teamRun
          ? step(
              !failed,
              failed ? (
                <>
                  {t("squadNotStarted", { name: names.squad ?? teamRun.teamId })}{" "}
                  {isKnownReason(lastReason)
                    ? t(`reason.${lastReason}`)
                    : (lastError ?? t("reason.other"))}
                </>
              ) : (
                t("squadStarted", { name: names.squad ?? teamRun.teamId })
              )
            )
          : null}
      </ul>
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={busy || disabledReason !== undefined}
          title={disabledReason}
          data-testid={`draft-follow-up-retry-${draft.id}`}
          onClick={() => settle("retry")}
        >
          {t("retry")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-2.5 text-xs"
          disabled={busy || disabledReason !== undefined}
          title={disabledReason}
          data-testid={`draft-follow-up-dismiss-${draft.id}`}
          onClick={() => settle("dismiss")}
        >
          {t("dismiss")}
        </Button>
      </div>
    </div>
  )
}
