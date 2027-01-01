"use client"

/**
 * "Also revoke the share links made from this conversation" — the option
 * every conversation delete confirm offers (ADR-0222 §10).
 *
 * A share link is an independent encrypted copy, so deleting the
 * conversation leaves it working; that is the default, and the option is
 * shown only when there is a link to revoke. It covers the links made on this
 * device (the only ones it can revoke: the owner token lives in this device's
 * mirror), live while the confirm is open.
 *
 * A link made from several conversations also holds ones that are staying.
 * Revoking it takes those away from its readers too, so each such link names
 * them and is picked on its own, never with the rest.
 *
 * What is picked is the links themselves, so what runs is what was read. The
 * revocation reports itself link by link, apart from the delete: either can
 * fail without the other, and Retry sends only what is still not confirmed.
 */

import { useCallback, useId } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { useClientLiveQuery } from "@/hooks/data"
import { getSessionsByIds } from "@/lib/db/sessions"
import { sharedLinkSessionIds, type SharedLinkSummary } from "@/lib/db/shared-links"
import { listLiveShareLinksForSessions, revokeShareLinks } from "@/lib/share/session-links"

/** Links one toast names before it counts the rest. */
const NAMED_LINKS = 5

interface OfferedLinks {
  /** Made only from what is being deleted. */
  own: SharedLinkSummary[]
  /** Also made from conversations that stay, each with their titles. */
  combined: { link: SharedLinkSummary; staying: (string | undefined)[] }[]
}

const NOTHING: OfferedLinks = { own: [], combined: [] }

async function readOfferedLinks(sessionIds: readonly string[]): Promise<OfferedLinks> {
  const links = await listLiveShareLinksForSessions(sessionIds)
  const deleting = new Set(sessionIds)
  const stayingIn = (link: SharedLinkSummary) =>
    sharedLinkSessionIds(link).filter((id) => !deleting.has(id))
  const sessions = await getSessionsByIds([...new Set(links.flatMap(stayingIn))])
  const titles = new Map(sessions.map((session) => [session.id, session.title]))
  return {
    own: links.filter((link) => stayingIn(link).length === 0),
    combined: links
      .map((link) => ({ link, staying: stayingIn(link).map((id) => titles.get(id)) }))
      .filter(({ staying }) => staying.length > 0),
  }
}

function useSharedLinkName(): (link: SharedLinkSummary) => string {
  const t = useTranslations("share.myShares")
  return useCallback((link) => link.title || t(`kind.${link.kind}`), [t])
}

export interface RevokeShareLinksOptionProps {
  sessionIds: readonly string[]
  /** Row ids of the links picked so far. */
  selected: readonly string[]
  onSelectedChange: (linkIds: string[]) => void
}

export function RevokeShareLinksOption({
  sessionIds,
  selected,
  onSelectedChange,
}: RevokeShareLinksOptionProps) {
  const t = useTranslations("share.deleteLinks")
  const tShares = useTranslations("share.myShares")
  const format = useFormatter()
  const nameOf = useSharedLinkName()
  const id = useId()
  const key = sessionIds.join("\u0000")
  const { own, combined } =
    useClientLiveQuery(() => readOfferedLinks(key ? key.split("\u0000") : []), [key], NOTHING) ??
    NOTHING
  if (own.length === 0 && combined.length === 0) return null

  const pick = (links: readonly SharedLinkSummary[], checked: boolean) => {
    const ids = new Set(links.map((link) => link.id))
    const rest = selected.filter((linkId) => !ids.has(linkId))
    onSelectedChange(checked ? [...rest, ...ids] : rest)
  }

  return (
    <div className="w-full min-w-0 space-y-3" data-testid="revoke-share-links-option">
      {own.length > 0 ? (
        <div className="flex items-start gap-2">
          <Checkbox
            id={`${id}-own`}
            checked={own.every((link) => selected.includes(link.id))}
            onCheckedChange={(next) => pick(own, next === true)}
            className="mt-0.5"
          />
          <Label htmlFor={`${id}-own`} className="text-sm leading-snug font-normal">
            {t("option", { count: own.length })}
          </Label>
        </div>
      ) : null}
      {combined.length > 0 ? (
        <div role="group" aria-labelledby={`${id}-combined`} className="space-y-2">
          <p id={`${id}-combined`} className="text-sm leading-snug text-muted-foreground">
            {t("combined", { count: combined.length })}
          </p>
          <ul className="max-h-40 space-y-2 overflow-y-auto">
            {combined.map(({ link, staying }) => {
              const named = staying
                .filter((title) => title !== undefined)
                .map((title) => title || tShares("untitledConversation"))
              const gone = staying.length - named.length
              return (
                <li key={link.id} className="flex items-start gap-2">
                  <Checkbox
                    id={`${id}-${link.id}`}
                    checked={selected.includes(link.id)}
                    onCheckedChange={(next) => pick([link], next === true)}
                    className="mt-0.5"
                  />
                  <Label
                    htmlFor={`${id}-${link.id}`}
                    className="block min-w-0 text-sm leading-snug font-normal break-words"
                  >
                    <span className="block font-medium">{nameOf(link)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {t("alsoHolds", {
                        names: format.list([
                          ...named,
                          ...(gone > 0 ? [t("deletedConversations", { count: gone })] : []),
                        ]),
                      })}
                    </span>
                  </Label>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** Revoke the links picked in a delete's confirm, naming in a toast how each one went. */
export function useRevokeShareLinksAfterDelete(): (linkIds: readonly string[]) => void {
  const t = useTranslations("share.deleteLinks")
  const format = useFormatter()
  const nameOf = useSharedLinkName()
  return useCallback(
    function revoke(linkIds: readonly string[]) {
      const names = (links: readonly SharedLinkSummary[]) =>
        format.list([
          ...links.slice(0, NAMED_LINKS).map(nameOf),
          ...(links.length > NAMED_LINKS
            ? [t("moreLinks", { count: links.length - NAMED_LINKS })]
            : []),
        ])
      void revokeShareLinks(linkIds)
        .then((results) => {
          const revoked = results.filter((result) => result.revoked).map(({ link }) => link)
          const failed = results.filter((result) => !result.revoked).map(({ link }) => link)
          if (revoked.length > 0) {
            toast.success(t("revoked", { count: revoked.length }), { description: names(revoked) })
          }
          if (failed.length > 0) {
            toast.error(t("failed", { count: failed.length }), {
              description: names(failed),
              action: { label: t("retry"), onClick: () => revoke(failed.map((link) => link.id)) },
            })
          }
        })
        .catch(() => toast.error(t("failedAll")))
    },
    [format, nameOf, t]
  )
}
