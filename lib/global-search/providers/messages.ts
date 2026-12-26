/**
 * Message history hits (ADR-0129), on top of the ADR-0099 engine.
 *
 * Two projections of the same search:
 *   - `chats` scope   → one row per conversation ("conversations mentioning …")
 *   - `messages`/`all` → every message hit, deepest list, role + time chips
 *
 * The engine already handles exposure, archive, workspace, branch dedupe and
 * absolute scoring; this provider only translates the query's filters, maps
 * the outcome onto items, and reports coverage honestly (a backfill in flight
 * is `indexing`; older history left unscanned is `partial`).
 */

import { MessageSquareTextIcon } from "lucide-react"

import {
  type ChatSearchDeps,
  type ChatSearchOutcome,
  type ChatSearchQuery,
  type ChatSearchResult,
} from "@/lib/chat/search/engine"
import { searchChatHistoryWithHost } from "@/lib/chat/search/host-history-search"
import type { ChatSearchTextRow } from "@/lib/db/chat-search-text"
import { normalizeMessageScore } from "../scoring"
import type {
  GlobalSearchAction,
  GlobalSearchContext,
  GlobalSearchCoverage,
  GlobalSearchItem,
  GlobalSearchProvider,
  ParsedGlobalSearchQuery,
} from "../types"

export const MESSAGES_PROVIDER_ID = "builtin.messages"

/** Below this the engine would scan the whole corpus for one letter. */
export const MIN_MESSAGE_QUERY_LENGTH = 2

export interface MessagesProviderDeps {
  /** Defaults to the ADR-0099 engine. */
  search?: (
    query: ChatSearchQuery,
    overrides?: Partial<ChatSearchDeps>
  ) => Promise<ChatSearchOutcome>
  /** Streaming / not-yet-indexed rows — the dialog supplies these from the chat store. */
  pendingRows?: () => readonly ChatSearchTextRow[]
}

/** Translate parsed filters + scope into an engine query. */
export function toChatSearchQuery(
  parsed: ParsedGlobalSearchQuery,
  ctx: GlobalSearchContext,
  limit: number
): ChatSearchQuery {
  const f = parsed.filters
  const currentWorkspaceId = f.workspace === "current" ? ctx.activeProjectId : undefined
  return {
    query: parsed.text,
    limit,
    includeArchived: f.archived === true,
    // A conversation of no workspace belongs to every one of them, as in the
    // sessions provider: the same query must not find its title and miss its
    // messages.
    ...(currentWorkspaceId ? { projectId: currentWorkspaceId, includeUnscoped: true } : {}),
    collapseBySession: ctx.scope === "chats",
    roles: f.roles && f.roles.length > 0 ? f.roles : undefined,
    after: f.after,
    before: f.before,
    includeScopedAsides: ctx.includeScopedAsides === true,
  }
}

/**
 * Where a hit opens. Messages of a platform-bound (IM) session live in the
 * Inbox route, not the main chat — sending the user to `/` for one would land
 * them in a pane that cannot reply on the platform.
 */
export function messageHitAction(
  result: Pick<ChatSearchResult, "sessionId" | "messageId" | "asideParentId">,
  ctx: Pick<GlobalSearchContext, "sessions">
): GlobalSearchAction {
  const binding = ctx.sessions.find((s) => s.id === result.sessionId)?.platformBinding
  if (binding) {
    return {
      type: "open-inbox-conversation",
      conversationKey: binding.conversationKey,
      messageId: result.messageId,
    }
  }
  const session = ctx.sessions.find((s) => s.id === result.sessionId)
  const parentId =
    result.asideParentId ??
    (session?.kind === "resource-workbench" && session.surfaceBinding?.kind === "session"
      ? session.surfaceBinding.sessionId
      : undefined)
  return {
    type: "open-session",
    sessionId: result.sessionId,
    messageId: result.messageId,
    ...(parentId ? { parentSessionId: parentId } : {}),
  }
}

export function messageResultToItem(
  result: ChatSearchResult,
  ctx: GlobalSearchContext
): GlobalSearchItem {
  const roleLabel = ctx.t(`globalSearch.roles.${roleKey(result.role)}`)
  const action = messageHitAction(result, ctx)
  const parent =
    action.type === "open-session" && action.parentSessionId
      ? ctx.sessions.find((s) => s.id === action.parentSessionId)
      : undefined
  return {
    id: `message:${result.messageId}`,
    kind: "message",
    title: result.sessionTitle?.trim() || ctx.t("globalSearch.untitledConversation"),
    subtitle: result.snippet.text,
    subtitlePositions: result.snippet.positions,
    meta: parent
      ? ctx.t("globalSearch.sideChatOf", {
          title: parent.title || ctx.t("globalSearch.untitledConversation"),
        })
      : roleLabel,
    icon: { lucide: MessageSquareTextIcon },
    score: normalizeMessageScore(result.score),
    timestamp: result.createdAt,
    extra: {
      role: result.role,
      // Carried so the row can be REFERENCED, not only opened: a message
      // reference is addressed by conversation and message together.
      sessionId: result.sessionId,
      archived: result.archived,
      otherBranchCount: result.otherBranchCount,
      occurrenceCount: result.count,
      snippet: result.snippet,
    },
    action,
  }
}

function roleKey(role: string): "user" | "assistant" | "system" | "other" {
  if (role === "user" || role === "assistant" || role === "system") return role
  return "other"
}

export function coverageOf(outcome: ChatSearchOutcome): GlobalSearchCoverage {
  if (outcome.indexIncomplete) return "indexing"
  if (outcome.moreOlderHistory) return "partial"
  return "complete"
}

export function createMessagesProvider(deps: MessagesProviderDeps = {}): GlobalSearchProvider {
  return {
    id: MESSAGES_PROVIDER_ID,
    kind: "message",
    async search({ query, ctx, limit, signal, onPartial }) {
      if (
        signal.aborted ||
        query.filters.titleOnly ||
        query.text.length < MIN_MESSAGE_QUERY_LENGTH
      ) {
        return { items: [] }
      }
      const request = toChatSearchQuery(query, ctx, limit)
      const overrides = { signal, ...(deps.pendingRows && { pendingRows: deps.pendingRows }) }
      const project = (outcome: ChatSearchOutcome) => ({
        items: outcome.results.map((r) => messageResultToItem(r, ctx)),
        // The engine reports "more exists" without a count; surface it as truncation.
        truncated: outcome.moreOlderHistory,
        coverage: coverageOf(outcome),
      })
      const outcome = deps.search
        ? await deps.search(request, overrides)
        : await searchChatHistoryWithHost(request, {
            overrides,
            onLocal: onPartial && ((local) => onPartial(project(local))),
          })
      return signal.aborted ? { items: [] } : project(outcome)
    },
  }
}
