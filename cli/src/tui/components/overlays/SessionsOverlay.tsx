/**
 * The `/sessions` picker: past sessions filtered by title, or — after Tab —
 * found by what was said in them (G02), each with a preview of its first
 * match and when it was written. Resuming a message-text hit asks for the
 * find bar to land on the query once the session is on screen.
 *
 * The reducer owns the highlight and the results (`overlay.body`), and both
 * it and this list read the rows through `sessionOverlayRows`, so the
 * highlight never ranges over rows that are not shown.
 */
import React, { useMemo } from "react"
import type { Dispatch } from "react"

import { useSessionBodySearch } from "../../hooks/useSessionBodySearch"
import { useCliLocale, useCliTranslations } from "../../i18n"
import { useModalInput } from "../../input/input-router"
import { stringWidth } from "../../markdown/width"
import {
  BODY_QUERY_MIN,
  bodyNeedleReady,
  bodySearchNeedle,
  fitSnippet,
  formatHitWhen,
  type SessionBodySearcher,
} from "../../runtime/session-body-index"
import { SEARCHABLE_MIN, sessionOverlayRows } from "../../state/overlay-search"
import type { Overlay, SessionBodyMatch, TuiAction } from "../../state/types"
import { SelectList } from "../SelectList"

export interface SessionsOverlayProps {
  overlay: Extract<Overlay, { kind: "sessions" }>
  dispatch: Dispatch<TuiAction>
  width: number
  maxRows: number
  /** Search what the listed sessions said; without it the picker filters titles only. */
  searchBodies?: SessionBodySearcher
  onResume: (sessionId: string) => void
  /** Land the find bar on `query` once session `sessionId` is on screen. */
  onFind?: (sessionId: string, query: string) => void
}

export function SessionsOverlay({
  overlay,
  dispatch,
  width,
  maxRows,
  searchBodies,
  onResume,
  onFind,
}: SessionsOverlayProps) {
  const t = useCliTranslations("cliUiSessionSearch")
  const locale = useCliLocale()
  const query = overlay.query ?? ""
  const needle = bodySearchNeedle(query)
  const body = overlay.body
  const sessionIds = useMemo(() => overlay.items.map((item) => item.sessionId), [overlay.items])
  useSessionBodySearch({
    search: searchBodies,
    query,
    sessionIds,
    enabled: Boolean(body),
    onResults: (results) => dispatch({ type: "SESSIONS_BODY_RESULTS", results }),
  })
  // Tab is no list key, so it reaches here whatever the list does with the rest.
  useModalInput(() => dispatch({ type: "SESSIONS_BODY_TOGGLE" }), {
    isActive: Boolean(searchBodies),
    shouldHandle: (_input, key) => key.tab,
  })

  const rows = sessionOverlayRows(overlay)
  const hintWidth = Math.max(16, Math.floor(width / 2))
  const hitHint = (match: SessionBodyMatch) => {
    const key = match.count > 1 ? "hits" : "hit"
    const params = { when: formatHitWhen(match.at, locale), count: match.count }
    const prefix = stringWidth(t(key, { ...params, snippet: "" }))
    return t(key, { ...params, snippet: fitSnippet(match, hintWidth - prefix) })
  }
  const items = rows.map(({ session, match }) => ({
    label: session.title,
    hint: match
      ? hitHint(match)
      : t(session.turns === 1 ? "picker.turn" : "picker.turns", { count: session.turns }),
  }))

  const searching = Boolean(body && (!body.done || body.query !== needle))
  const current = body?.query === needle ? body : undefined
  const emptyHint = !body
    ? t("picker.empty")
    : !bodyNeedleReady(needle)
      ? t("tooShort", { min: BODY_QUERY_MIN })
      : searching
        ? t("searching")
        : t("noMatches")
  const footerHint = !searchBodies
    ? t("picker.footerPlain")
    : !body
      ? t("picker.footer")
      : searching && bodyNeedleReady(needle)
        ? t("picker.footerSearching", {
            scanned: current?.scanned ?? 0,
            total: current?.total || overlay.items.length,
          })
        : t("picker.footerBody")
  const placeholder = !searchBodies
    ? t("picker.placeholderPlain")
    : body
      ? t("picker.placeholderBody")
      : t("picker.placeholder")

  return (
    <SelectList
      title={t(body ? "picker.titleBody" : "picker.title")}
      items={items}
      index={overlay.index}
      width={width}
      maxRows={maxRows}
      query={query}
      // Lazy search: short lists stay chrome-free, but typing always filters —
      // the search row appears with the first typed character, or with Tab.
      searchRowVisible={overlay.items.length >= SEARCHABLE_MIN || query.length > 0 || !!body}
      searchPlaceholder={placeholder}
      emptyHint={emptyHint}
      footerHint={footerHint}
      onQueryChange={(next) => dispatch({ type: "OVERLAY_QUERY", query: next })}
      onMove={(delta) => dispatch({ type: "OVERLAY_MOVE", delta })}
      onSelect={(index) => {
        const picked = rows[index]
        if (!picked) return
        dispatch({ type: "OVERLAY_CLOSE" })
        // Asked for before the resume, so the request is waiting when it lands.
        if (picked.match) onFind?.(picked.session.sessionId, query.trim())
        onResume(picked.session.sessionId)
      }}
      onCancel={() => dispatch({ type: "OVERLAY_CLOSE" })}
    />
  )
}
