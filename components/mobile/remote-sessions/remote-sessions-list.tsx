"use client"

/**
 * Remote Session Control: mobile session picker.
 *
 * Lists the host's chat sessions so the operator can open one for live
 * viewing and control. Tapping a row calls `onSelect` with its id and the
 * parent route swaps in `<RemoteSessionDetail>`.
 *
 * Reads the synced `sessions` table through `useDexieFirstQuery` rather than
 * calling `session_list` over RPC. `sessions` is a critical-stage synced table
 * (`lib/sync/companion-sync.ts`), so the rows are already on the device and
 * the list paints offline, after a cold deep link, and while the Host is
 * reconnecting. The old RPC-in-an-effect version was the exact pattern the
 * hook replaced, and off the network it showed nothing but an error string.
 * A failed background pull is reported as a line under the list instead of
 * replacing it.
 */

import { useState } from "react"
import {
  sessionIndexChannel,
  type HostStateTurnStatus,
} from "@cognia/agent-config-types/host-state"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { Surface } from "@/components/surface/surface"
import { useDexieFirstQuery } from "@/hooks/data/use-dexie-first-query"
import { getDb } from "@/lib/db/schema"
import type { ChatSession } from "@cognia/agent-config-types"

export interface RemoteSessionsListProps {
  onSelect: (sessionId: string) => void
}

/** Newest sessions first, one screen's worth. */
export const REMOTE_SESSIONS_LIST_LIMIT = 50

export const REMOTE_SESSION_STATUSES = [
  "awaiting-decision",
  "running",
  "queued",
  "stopping",
  "idle",
  "completed",
  "aborted",
  "retryable-error",
  "fatal-error",
  "unknown",
] as const satisfies readonly (HostStateTurnStatus | "unknown")[]

type SessionRow = ChatSession & { turn?: HostStateTurnStatus; sourceHostAgent?: boolean }

function sessionDetails(session: SessionRow, activeHost?: string) {
  const origin = session.hostBinding?.origin
  const lane = session.runtimeRef
  const context = session.executionContext
  const base = context?.execution?.base
  const host = origin?.kind === "remote" ? origin.hostId : activeHost
  const agent =
    lane?.kind === "host"
      ? (lane.name ?? lane.configId)
      : lane?.kind === "external"
        ? lane.agentId
        : !session.sourceHostAgent
          ? lane?.engine
          : undefined
  return [
    host,
    agent,
    context?.worktreePath ||
      session.hostBinding?.workspaceRoot ||
      context?.projectRoot ||
      session.workingDir ||
      session.projectId,
    context?.branch ?? (base?.kind === "gitRef" ? base.gitRef : context?.baseRef),
    context?.environment?.kind === "environment" ? context.environment.environmentId : undefined,
  ]
    .filter(Boolean)
    .join(" · ")
}

export function RemoteSessionsList({ onSelect }: RemoteSessionsListProps) {
  const t = useTranslations("mobile.remoteSessions.list")
  const [page, setPage] = useState(0)
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState("")
  const runtime = useRuntimeSnapshot()
  const host = runtime.target?.id
  const target = runtime.host?.hostStateScope?.runtimeTargetId ?? host
  const needle = search.trim().toLowerCase()
  const query = useDexieFirstQuery<SessionRow[] | null>({
    query: async () => {
      const db = getDb()
      const index = target
        ? (await db.hostStateChannels.get(sessionIndexChannel(target)))?.state
        : undefined
      const turns = new Map(
        index?.kind === "session-index"
          ? index.sessions.map((session) => [session.sessionId, session.turn] as const)
          : []
      )
      // Filter the whole mirror, then page the matching rows. The extra row
      // answers whether another page exists without a second count query.
      const sessions = db.sessions.orderBy("updatedAt").reverse()
      if (needle || status) {
        sessions.filter(
          (session) =>
            (!status || (turns.get(session.id) ?? "unknown") === status) &&
            (!needle ||
              [session.title, session.projectId, sessionDetails(session, host)]
                .join(" ")
                .toLowerCase()
                .includes(needle))
        )
      }
      const rows = await sessions
        .offset(page * REMOTE_SESSIONS_LIST_LIMIT)
        .limit(REMOTE_SESSIONS_LIST_LIMIT + 1)
        .toArray()
      return rows.map((session) => ({ ...session, turn: turns.get(session.id) }))
    },
    deps: [page, needle, status, target, host],
    initial: null,
    table: "sessions",
  })
  const sessions = query.data

  if (sessions === null || sessions === undefined) {
    return (
      <p className="p-4 text-xs text-muted-foreground" data-testid="remote-sessions-loading">
        {t("loading")}
      </p>
    )
  }

  const hasNext = sessions.length > REMOTE_SESSIONS_LIST_LIMIT
  return (
    <div className="flex h-full flex-col gap-2 p-3" data-testid="remote-sessions-list">
      <Input
        type="search"
        value={search}
        aria-label={t("search")}
        placeholder={t("search")}
        onChange={(event) => {
          setSearch(event.target.value)
          setPage(0)
        }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <NativeSelect
          native
          aria-label={t("filter")}
          value={status}
          onChange={(event) => {
            setStatus(event.target.value)
            setPage(0)
          }}
        >
          <option value="">{t("all")}</option>
          {REMOTE_SESSION_STATUSES.map((value) => (
            <option key={value} value={value}>
              {t(`status.${value}`)}
            </option>
          ))}
        </NativeSelect>
        {page > 0 && (
          <Button variant="ghost" onClick={() => setPage(page - 1)}>
            {t("previous")}
          </Button>
        )}
        {hasNext && (
          <Button
            variant="ghost"
            data-testid="remote-sessions-next"
            onClick={() => setPage(page + 1)}
          >
            {t("next")}
          </Button>
        )}
      </div>
      {sessions.length === 0 ? (
        <p className="p-4 text-xs text-muted-foreground" data-testid="remote-sessions-empty">
          {needle || status || page ? t("noMatches") : t("empty")}
        </p>
      ) : (
        <Surface
          key={page}
          layer="raised"
          radius="panel"
          className="min-h-0 overflow-y-auto border"
        >
          {sessions.slice(0, REMOTE_SESSIONS_LIST_LIMIT).map((s) => (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              onClick={() => onSelect(s.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  onSelect(s.id)
                }
              }}
              aria-label={t("openAria", { title: s.title ?? t("untitled") })}
              data-testid={`remote-session-row-${s.id}`}
              className="cursor-pointer px-3 py-2.5 transition-colors not-last:border-b hover:bg-accent/40"
            >
              <div className="flex items-baseline justify-between gap-2">
                <p className="truncate text-sm">{s.title ?? t("untitled")}</p>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t(`status.${s.turn ?? "unknown"}`)}
                </span>
              </div>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {s.sourceHostAgent ? t("sourceAgent") + " · " : null}
                {sessionDetails(s, host)}
              </p>
            </div>
          ))}
        </Surface>
      )}
      {query.error ? (
        <p className="text-xs text-destructive" data-testid="remote-sessions-error">
          {t("error", { reason: query.error })}
        </p>
      ) : null}
    </div>
  )
}
