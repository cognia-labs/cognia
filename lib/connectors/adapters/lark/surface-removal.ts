/**
 * Take a published Cognia chat surface back down (plan 2026-07-24 P4, rollback).
 *
 * Flipping `larkChatTab` / `larkGroupMenu` off used to make the reconciler
 * return `"skipped"` and nothing else: the tab or menu stayed live in every
 * chat, still pointing at a URL the operator had just decided to withdraw. The
 * runbook's answer was "remove them manually", which does not scale past a
 * handful of chats and leaves dangling public entry points in the meantime.
 *
 * API contract (open.feishu.cn, 2026-07):
 *   - `DELETE /im/v1/chats/{id}/chat_tabs/delete_tabs` body `{tab_ids}`
 *   - `DELETE /im/v1/chats/{id}/menu_tree` body `{chat_menu_top_level_ids}`
 *
 * Removal is best-effort by design: a chat the bot was kicked from, or a tab a
 * human already deleted, must still reach the `removed` state locally instead
 * of wedging the row in a retry loop over something that is already gone.
 */

import { getAdapterInstance } from "@/lib/db/adapter-instances"
import { appendAudit } from "@/lib/connectors/audit"
import type { LarkChatSurfaceRow, LarkChatSurfaceType } from "@/lib/db/connector-types"
import {
  listChatSurfaces,
  markChatSurfaceBlocked,
  markChatSurfaceError,
  setChatSurfaceStatus,
} from "@/lib/db/lark-chat-surfaces"
import { isLarkFeatureEnabled } from "@/lib/connectors/feature-flags"
import {
  classifyScopeError,
  larkTenantRequest,
  type LarkCredentials,
  type LarkTenantRequest,
} from "./http"
import {
  CHAT_TAB_WRITE_SCOPE,
  isCogniaOwnedSurfaceUrl,
  type SurfaceReconcileContext,
} from "./chat-tabs"
import { GROUP_MENU_WRITE_SCOPE } from "./group-menu"

export interface SurfaceRemovalDependencies {
  request: LarkTenantRequest
  getAdapter: typeof getAdapterInstance
  setStatus: typeof setChatSurfaceStatus
  markError: typeof markChatSurfaceError
  markBlocked: typeof markChatSurfaceBlocked
  list: typeof listChatSurfaces
  audit: typeof appendAudit
  now: () => number
}

function withDefaults(overrides: Partial<SurfaceRemovalDependencies>): SurfaceRemovalDependencies {
  return {
    request: (creds, method, path, body, purpose, options) =>
      larkTenantRequest(creds, method, path, body, purpose, options),
    getAdapter: getAdapterInstance,
    setStatus: setChatSurfaceStatus,
    markError: markChatSurfaceError,
    markBlocked: markChatSurfaceBlocked,
    list: listChatSurfaces,
    audit: appendAudit,
    now: Date.now,
    ...overrides,
  }
}

/**
 * Distinguish permanent "already gone / unreachable chat" errors from
 * transient failures (5xx, 429, network timeout, credential hiccups) so
 * failed platform deletions stay retryable instead of silently retiring
 * as `removed` (F10).
 */
function isTerminalDeleteError(err: unknown): boolean {
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status?: unknown }).status)
      : undefined
  if (status === 404) return true
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? Number((err as { code?: unknown }).code)
      : undefined
  if (code !== undefined && [230002, 232001, 232002, 232003, 232025].includes(code)) return true
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    msg.includes("not found") ||
    msg.includes("not exist") ||
    msg.includes("already deleted") ||
    msg.includes("bot is not in") ||
    msg.includes("not in the chat") ||
    msg.includes("not in chat") ||
    msg.includes("dissolved") ||
    msg.includes("disbanded") ||
    msg.includes("p2p") ||
    msg.includes("unsupported chat")
  )
}

/**
 * Delete one published surface platform-side. Resolves even when it is gone.
 *
 * Module-private: `removeChatSurface` is the only caller and the only entry
 * anyone should use, because it also settles the local row. Exporting this
 * offered a way to delete the surface platform-side and leave the row behind.
 */
async function removePlatformSurface(
  deps: SurfaceRemovalDependencies,
  creds: LarkCredentials,
  chatId: string,
  surfaceType: LarkChatSurfaceType,
  platformSurfaceId: string
): Promise<void> {
  if (surfaceType === "chat_tab") {
    await deps.request(
      creds,
      "DELETE",
      `/im/v1/chats/${encodeURIComponent(chatId)}/chat_tabs/delete_tabs`,
      { tab_ids: [platformSurfaceId] },
      "service-data"
    )
    return
  }
  await deps.request(
    creds,
    "DELETE",
    `/im/v1/chats/${encodeURIComponent(chatId)}/menu_tree`,
    {
      chat_menu_top_level_ids: [platformSurfaceId],
    },
    "service-data"
  )
}

/**
 * Discover a Cognia-owned remote surface ID when a legacy synced row lacks
 * `platformSurfaceId` (IM09). Matches ONLY Cognia's exact owned URL/token so
 * operator-authored tabs or menus are never touched.
 */
async function discoverOwnedPlatformSurfaceId(
  deps: SurfaceRemovalDependencies,
  creds: LarkCredentials,
  adapterId: string,
  row: Pick<LarkChatSurfaceRow, "chatId" | "surfaceType" | "desiredUrl" | "tenantKey" | "appId">
): Promise<string | undefined> {
  if (!row.desiredUrl) return undefined
  const expected = {
    desiredUrl: row.desiredUrl,
    storedDesiredUrl: row.desiredUrl,
    adapterId,
    chatId: row.chatId,
    surfaceType: row.surfaceType,
    tenantKey: row.tenantKey,
    appId: row.appId,
  }
  if (row.surfaceType === "chat_tab") {
    const listed = (await deps.request(
      creds,
      "GET",
      `/im/v1/chats/${encodeURIComponent(row.chatId)}/chat_tabs/list_tabs`,
      undefined,
      "service-data"
    )) as {
      data?: {
        chat_tabs?: Array<{ tab_id?: string; tab_type?: string; tab_content?: { url?: string } }>
      }
    } | null
    return listed?.data?.chat_tabs?.find(
      (tab) =>
        Boolean(tab.tab_id) &&
        (!tab.tab_type || tab.tab_type === "url") &&
        isCogniaOwnedSurfaceUrl(tab.tab_content?.url, expected)
    )?.tab_id
  }
  const listed = (await deps.request(
    creds,
    "GET",
    `/im/v1/chats/${encodeURIComponent(row.chatId)}/menu_tree`,
    undefined,
    "service-data"
  )) as {
    data?: {
      menu_tree?: {
        chat_menu_top_levels?: Array<{
          chat_menu_top_level_id?: string
          chat_menu_item?: { action_type?: string; redirect_link?: { common_url?: string } }
        }>
      }
    }
  } | null
  return listed?.data?.menu_tree?.chat_menu_top_levels?.find(
    (item) =>
      Boolean(item.chat_menu_top_level_id) &&
      (!item.chat_menu_item?.action_type || item.chat_menu_item.action_type === "REDIRECT_LINK") &&
      isCogniaOwnedSurfaceUrl(item.chat_menu_item?.redirect_link?.common_url, expected)
  )?.chat_menu_top_level_id
}

export interface RemoveSurfacesResult {
  removed: number
  failed: number
}

/**
 * Withdraw one surface row: delete platform-side when we know its id (or can
 * discover Cognia's exact owned surface id for a legacy synced row, IM09),
 * then mark the local row `removed`. `removed` is terminal for the sweep, so
 * a withdrawn surface never silently reappears.
 */
export async function removeChatSurface(
  ctx: SurfaceReconcileContext,
  row: Pick<LarkChatSurfaceRow, "chatId" | "surfaceType" | "platformSurfaceId"> &
    Partial<Pick<LarkChatSurfaceRow, "desiredUrl" | "status" | "tenantKey" | "appId">>,
  overrides: Partial<SurfaceRemovalDependencies> = {}
): Promise<boolean> {
  const deps = withDefaults(overrides)
  let ok = true
  let surfaceId = row.platformSurfaceId
  const shouldDiscover = !surfaceId && Boolean(row.desiredUrl)
  if (surfaceId || shouldDiscover) {
    try {
      const creds = await ctx.resolveCreds()
      if (!surfaceId && shouldDiscover) {
        surfaceId = await discoverOwnedPlatformSurfaceId(deps, creds, ctx.adapterId, {
          chatId: row.chatId,
          surfaceType: row.surfaceType,
          desiredUrl: row.desiredUrl,
          tenantKey: row.tenantKey,
          appId: row.appId,
        })
      }
      if (surfaceId) {
        await removePlatformSurface(deps, creds, row.chatId, row.surfaceType, surfaceId)
      }
    } catch (err) {
      ok = false
      const writeScope =
        row.surfaceType === "chat_tab" ? CHAT_TAB_WRITE_SCOPE : GROUP_MENU_WRITE_SCOPE
      const scopeErr = classifyScopeError(err, writeScope)
      if (scopeErr) {
        await deps.markBlocked(
          ctx.adapterId,
          row.chatId,
          row.surfaceType,
          scopeErr.message,
          deps.now()
        )
        await deps
          .audit({
            adapterId: ctx.adapterId,
            kind: "chat_tab.sync_failed",
            at: deps.now(),
            reason: scopeErr.message,
            fields: {
              chatId: row.chatId,
              surfaceType: row.surfaceType,
              operation: "remove",
              terminal: true,
            },
          })
          .catch(() => undefined)
        return false
      }
      if (!isTerminalDeleteError(err)) {
        // Transient platform/network failure: keep `platformSurfaceId` and park
        // with exponential backoff so subsequent sweeps retry removal (F10).
        const reason = err instanceof Error ? err.message : String(err)
        await deps.markError(ctx.adapterId, row.chatId, row.surfaceType, reason, deps.now())
        await deps
          .audit({
            adapterId: ctx.adapterId,
            kind: "chat_tab.sync_failed",
            at: deps.now(),
            reason: "platform_delete_failed",
            message: reason,
            fields: { chatId: row.chatId, surfaceType: row.surfaceType, operation: "remove" },
          })
          .catch(() => undefined)
        return false
      }
    }
  }
  await deps.setStatus(ctx.adapterId, row.chatId, row.surfaceType, "removed", deps.now())
  await deps
    .audit({
      adapterId: ctx.adapterId,
      kind: "chat_tab.removed",
      at: deps.now(),
      ...(ok ? {} : { reason: "platform_delete_failed" }),
      fields: { chatId: row.chatId, surfaceType: row.surfaceType },
    })
    .catch(() => undefined)
  return ok
}

/**
 * Withdraw every surface whose feature flag is now off. Called from the
 * settings card when an operator flips a surface flag down, so the rollback
 * lever in the runbook is a button rather than a manual API session.
 */
export async function removeDisabledLarkSurfaces(
  ctx: SurfaceReconcileContext,
  overrides: Partial<SurfaceRemovalDependencies> = {}
): Promise<RemoveSurfacesResult> {
  const deps = withDefaults(overrides)
  const adapterRow = await deps.getAdapter(ctx.adapterId).catch(() => undefined)
  const tabsOn = isLarkFeatureEnabled("larkChatTab", adapterRow)
  const menusOn = isLarkFeatureEnabled("larkGroupMenu", adapterRow)
  const result: RemoveSurfacesResult = { removed: 0, failed: 0 }

  for (const row of await deps.list(ctx.adapterId)) {
    if (row.status === "removed") continue
    const stillEnabled = row.surfaceType === "chat_tab" ? tabsOn : menusOn
    if (stillEnabled) continue
    const ok = await removeChatSurface(ctx, row, overrides)
    if (ok) result.removed += 1
    else result.failed += 1
  }
  return result
}
