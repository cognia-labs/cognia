/**
 * Lark's contribution to the vendor-neutral IM framework (ADR-0250 §14,
 * `lib/connectors/vendor-contribution.ts`). Listed in `../_vendors.ts`.
 *
 * Every framework file that reads the seam loads this module, so it imports
 * only light constants eagerly; each hook loads the code it needs.
 */

import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ConversationRoomRoster } from "@/lib/db/connector-types"
import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"
import { LARK_CAPS } from "./capability"

/** A Lark open id, the only id an ephemeral card or a direct message can address. */
const LARK_OPEN_ID = /^ou_[A-Za-z0-9_-]+$/

/** A Lark direct chat, including a topic opened inside one. */
function isPrivateConversation(event: NormalizedInboundEvent): boolean {
  return (
    event.channel.kind === "private" ||
    event.conversationAddress?.scopeKind === "private" ||
    event.conversationRef.channelKind === "private" ||
    event.conversationRef.scopeKind === "private"
  )
}

/** The run state a result card shows for a projected run's terminal status. */
function cardStatus(status: string): "done" | "interrupted" | "error" {
  return status === "completed" ? "done" : status === "cancelled" ? "interrupted" : "error"
}

/** Extract non-empty `commandName -> commandId` mappings from adapter settings. */
function readManagedSlashCommandIds(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

export const larkContribution: ConnectorVendorContribution = {
  platform: "lark",
  resumesMultipart: true,
  // "Requests with the same uuid send at most one message within one hour"
  // (https://open.feishu.cn/document/server-docs/im-v1/message/create).
  dedupeWindowMs: 60 * 60_000,
  capabilities: LARK_CAPS,
  builtInSkills: {
    families: ["lark.base", "lark.calendar", "lark.doc", "lark.sheets", "lark.task", "lark.wiki"],
    load: () => import("./builtin-skills"),
    checkCredentials: async (row) => {
      const { resolveLarkAuth } = await import("@/lib/auth-providers/feishu/cli/auth-bridge")
      const result = await resolveLarkAuth({ adapterId: row.id, identity: "user" })
      if (result.ok) {
        return { status: "ready", reason: "vendor_auth_ready" }
      }
      if (result.reason === "missing_app_id" || result.reason === "missing_app_secret") {
        return { status: "missing", reason: "vendor_auth_missing_credentials" }
      }
      if (result.reason === "adapter_disabled") {
        return { status: "disabled", reason: "vendor_auth_disabled" }
      }
      if (
        result.reason === "user_not_authorized" ||
        result.reason === "personal_access_refused" ||
        result.reason === "tenant_token_failed"
      ) {
        return { status: "reauth_required", reason: "vendor_auth_user_reauth" }
      }
      return { status: "missing", reason: "vendor_auth_unconfigured" }
    },
  },
  // The account the connector is signed in as (the owner): who a run's
  // requester must be for an owner-only decision (ADR-0243 3C, D12).
  ownerPrincipal: (row) => {
    const connected = row.settings.connectedUser as
      { openId?: unknown; unionId?: unknown } | undefined
    if (typeof connected?.openId !== "string" || !connected.openId.trim()) return null
    return {
      remoteUserId: connected.openId,
      ...(typeof connected.unionId === "string" ? { unionId: connected.unionId } : {}),
    }
  },
  delegatedCredentials: {
    stateFor: async (row, person) =>
      (await import("./delegated-credentials")).larkDelegatedState(row, person),
    beginAuthorization: async (row, person) =>
      (await import("./delegated-credentials")).beginLarkDelegatedAuthorization(row, person),
    list: async (row) =>
      (await import("./delegated-credentials")).listLarkDelegatedAuthorizations(row),
    revoke: async (row, person) =>
      (await import("./delegated-credentials")).revokeLarkDelegatedAuthorization(row, person),
  },
  buildAdapter: async (row) => (await import("./build")).buildLarkAdapter(row),
  loadIdentityProbe: async () => (await import("./whoami")).probeBotIdentity,
  completeOAuth: async (code, state) => {
    const { handleLarkOAuth } = await import("@/lib/auth-providers/feishu/oauth-handler")
    await handleLarkOAuth(code, { state })
  },
  teardownRemoteResources: async (adapterId) => {
    const { connectorsKeyringGet } = await import("@/lib/connectors/tauri/commands")
    if (typeof connectorsKeyringGet !== "function") return
    const [appId, appSecret] = await Promise.all([
      connectorsKeyringGet(adapterId, "appId").catch(() => null),
      connectorsKeyringGet(adapterId, "appSecret").catch(() => null),
    ])
    if (!appId || !appSecret) return
    const creds = { appId, appSecret }
    const [
      { listChatSurfaces },
      { removeChatSurface },
      { removeLarkSlashCommands },
      { larkTenantRequest },
      { getAdapterInstance },
    ] = await Promise.all([
      import("@/lib/db/lark-chat-surfaces"),
      import("./surface-removal"),
      import("./slash-commands"),
      import("./http"),
      import("@/lib/db/adapter-instances"),
    ])

    const surfaces = await listChatSurfaces(adapterId).catch(() => [])
    for (const surface of surfaces) {
      if (surface.status === "removed") continue
      await removeChatSurface({ adapterId, resolveCreds: async () => creds }, surface).catch(
        () => undefined
      )
    }

    const instanceRow =
      typeof getAdapterInstance === "function"
        ? await getAdapterInstance(adapterId).catch(() => undefined)
        : undefined
    const settings = (instanceRow?.settings ?? {}) as {
      larkManagedSlashCommands?: unknown
      larkManagedSlashCommandIds?: unknown
      larkSlashRevokePending?: unknown
    }
    const managedNames = Array.isArray(settings.larkManagedSlashCommands)
      ? settings.larkManagedSlashCommands.filter((v): v is string => typeof v === "string")
      : undefined
    const managedCommandIds = readManagedSlashCommandIds(settings.larkManagedSlashCommandIds)
    const shouldRevokeSlash =
      (managedNames !== undefined && managedNames.length > 0) ||
      managedCommandIds !== undefined ||
      settings.larkSlashRevokePending === true
    if (shouldRevokeSlash) {
      await removeLarkSlashCommands(
        (method, path, body) => larkTenantRequest(creds, method, path, body, "adapter-admin"),
        { managedNames, managedCommandIds }
      ).catch(() => undefined)
    }
  },
  instanceTransfer: {
    operations: [
      { name: "lark_surfaces_list" },
      { name: "lark_surfaces_resync" },
      { name: "lark_web_sessions_list" },
      { name: "lark_web_sessions_prune" },
      {
        name: "lark_web_sessions_revoke",
        extraShape: (zod) => ({ sessionId: zod.string().min(1).max(256) }),
      },
    ],
    handleOperation: async (input, existing) => {
      if (input.operation === "lark_surfaces_list" || input.operation === "lark_surfaces_resync") {
        const { listChatSurfaces } = await import("@/lib/db/lark-chat-surfaces")
        if (input.operation === "lark_surfaces_list") {
          const surfaces = await listChatSurfaces(existing.id)
          return { id: existing.id, surfaces }
        }
        const { connectorsKeyringGet } = await import("@/lib/connectors/tauri/commands")
        const { resyncLarkChatSurfaces } = await import("./surface-sweep")
        const counts = await resyncLarkChatSurfaces({
          adapterId: existing.id,
          resolveCreds: async () => {
            const [appId, appSecret] = await Promise.all([
              connectorsKeyringGet(existing.id, "appId"),
              connectorsKeyringGet(existing.id, "appSecret"),
            ])
            return { appId: appId ?? "", appSecret: appSecret ?? "" }
          },
        })
        const surfaces = await listChatSurfaces(existing.id)
        return { id: existing.id, counts, surfaces }
      }

      if (
        input.operation === "lark_web_sessions_list" ||
        input.operation === "lark_web_sessions_prune" ||
        input.operation === "lark_web_sessions_revoke"
      ) {
        const { getWebSession, listWebSessions, pruneExpiredWebSessions, revokeWebSession } =
          await import("@/lib/db/lark-entry")
        if (input.operation === "lark_web_sessions_list") {
          const sessions = await listWebSessions(existing.id)
          return { id: existing.id, sessions }
        }
        if (input.operation === "lark_web_sessions_prune") {
          const pruned = await pruneExpiredWebSessions()
          const sessions = await listWebSessions(existing.id)
          return { id: existing.id, pruned, sessions }
        }
        const sessionId = typeof input.sessionId === "string" ? input.sessionId : ""
        const target = await getWebSession(sessionId)
        if (target && target.adapterId === existing.id) {
          await revokeWebSession(target.id)
        }
        const sessions = await listWebSessions(existing.id)
        return {
          id: existing.id,
          revoked: Boolean(target && target.adapterId === existing.id),
          sessions,
        }
      }

      throw new Error(`adapter_operation_unsupported: ${input.operation}`)
    },
    // When a paired client turns Lark chat tabs, group menus, or native `/`
    // commands off (enabled → disabled transition, or pending slash revoke),
    // execute platform withdrawal on the Host immediately (F09/F13/IM09).
    afterConfigure: async ({ previous, updated, patch }) => {
      if (!patch.settings || typeof patch.settings !== "object") return
      const { isLarkFeatureEnabled } = await import("@/lib/connectors/feature-flags")
      const tabTurnedOff =
        isLarkFeatureEnabled("larkChatTab", previous) &&
        !isLarkFeatureEnabled("larkChatTab", updated)
      const menuTurnedOff =
        isLarkFeatureEnabled("larkGroupMenu", previous) &&
        !isLarkFeatureEnabled("larkGroupMenu", updated)
      const surfaceTurnedOff = tabTurnedOff || menuTurnedOff
      const slashTurnedOff =
        (isLarkFeatureEnabled("larkNativeSlash", previous) &&
          !isLarkFeatureEnabled("larkNativeSlash", updated)) ||
        (!isLarkFeatureEnabled("larkNativeSlash", updated) &&
          updated.settings?.larkSlashRevokePending === true)
      if (!surfaceTurnedOff && !slashTurnedOff) return

      const { connectorsKeyringGet } = await import("@/lib/connectors/tauri/commands")
      const resolveCreds = async () => {
        const [appId, appSecret] = await Promise.all([
          connectorsKeyringGet(updated.id, "appId"),
          connectorsKeyringGet(updated.id, "appSecret"),
        ])
        return { appId: appId ?? "", appSecret: appSecret ?? "" }
      }
      if (surfaceTurnedOff) {
        const { removeDisabledLarkSurfaces } = await import("./surface-removal")
        await removeDisabledLarkSurfaces({ adapterId: updated.id, resolveCreds }).catch(
          () => undefined
        )
      }
      if (slashTurnedOff) {
        const [{ removeLarkSlashCommands }, { larkTenantRequest }] = await Promise.all([
          import("./slash-commands"),
          import("./http"),
        ])
        const creds = await resolveCreds().catch(() => ({ appId: "", appSecret: "" }))
        if (creds.appId && creds.appSecret) {
          const prevManaged = Array.isArray(updated.settings?.larkManagedSlashCommands)
            ? (updated.settings.larkManagedSlashCommands as unknown[]).filter(
                (v): v is string => typeof v === "string"
              )
            : undefined
          const managedCommandIds = readManagedSlashCommandIds(
            updated.settings?.larkManagedSlashCommandIds
          )
          const removeOptions = managedCommandIds
            ? { managedNames: prevManaged, managedCommandIds }
            : { managedNames: prevManaged }
          const removed = await removeLarkSlashCommands(
            (method, path, body) => larkTenantRequest(creds, method, path, body, "adapter-admin"),
            removeOptions
          ).catch(() => null)
          if (removed && removed.failed.length === 0) {
            const { patchAdapterInstanceSettings } = await import("@/lib/db/adapter-instances")
            await patchAdapterInstanceSettings(updated.id, {
              larkManagedSlashCommands: [],
              ...(managedCommandIds ? { larkManagedSlashCommandIds: {} } : {}),
              larkSlashRevokePending: false,
            }).catch(() => undefined)
          }
        }
      }
    },
  },
  passiveTransport: {
    // Only webhook mode waits for pushes; long-connection keeps its own socket health.
    applies: (row) => (row.settings as { transport?: string } | undefined)?.transport === "webhook",
    ping: async (row) => (await import("./health")).pingLark(row),
    failureReason: "lark_ping_failed",
  },
  avatar: {
    hosts: [
      "feishucdn.com",
      "larksuitecdn.com",
      "byteimg.com",
      "feishu.cn",
      "sf1-ttcdn-tos.pstatp.com",
    ],
    resolve: async (context) => (await import("./avatar")).resolveLarkAvatar(context),
  },
  // The chat-surface retry sweep and the bind-request expiry sweep. Without a
  // runtime-wide driver a surface that failed once stayed failed until a
  // restart (only adapter start, `bot.added` and the settings button retried
  // it), and an expired bind code stayed `pending`. They start once the
  // schedule module loads; disposing before then cancels the start.
  startRuntimeServices: () => {
    let disposed = false
    let handles: Array<{ dispose(): void }> = []
    void import("./surface-schedule")
      .then(({ startBindRequestExpirySweep, startLarkSurfaceSweep }) => {
        if (disposed) return
        handles = [startLarkSurfaceSweep(), startBindRequestExpirySweep()]
      })
      .catch((error: unknown) => {
        console.warn("[lark] runtime sweeps failed to start", error)
      })
    return [
      {
        dispose() {
          disposed = true
          for (const handle of handles) handle.dispose()
          handles = []
        },
      },
    ]
  },
  conversations: {
    isPrivate: isPrivateConversation,
    // A private topic, or the conversation the bot's menu opened, lists the
    // chat's sessions rather than one conversation key's.
    chatScopedSessions: (event) =>
      isPrivateConversation(event) &&
      (event.conversationRef.replyInThread === true ||
        event.channelData?.larkMenuConversation === true),
    deliveryProbe: (event) => event.channel.kind === "group",
  },
  commands: {
    renderReply: async (command, text, outcome) =>
      (await import("./command-cards")).buildLarkCommandReply(command, text, outcome),
    // Feishu draws the status view and scheduled tasks natively as Card 2.0.
    renderStatus: async (view) => (await import("./command-cards")).buildLarkStatusCard(view),
    renderTasks: async (tasks, quota, conversationKey, options) => {
      const [{ buildLarkTasksCard, extractScheduleTaskCallbacks }, { recordCallbackBinding }] =
        await Promise.all([
          import("./command-cards"),
          import("@/lib/connectors/adapters/_shared/a2ui-mapper"),
        ])
      const segment = buildLarkTasksCard(tasks, quota, {
        conversationKey,
        ...(options?.filter ? { filter: options.filter } : {}),
        ...(options?.step !== undefined ? { step: options.step } : {}),
      })
      if (conversationKey) {
        const adapterId = conversationKey.split(":")[1]
        if (adapterId) {
          const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000
          await Promise.all(
            extractScheduleTaskCallbacks(segment).map((cb) =>
              recordCallbackBinding({
                adapterId,
                actionId: cb.actionId,
                surfaceId: cb.surfaceId,
                componentId: cb.componentId,
                conversationKey,
                kind: "callback_query",
                payload: cb.payload,
                actorScope:
                  cb.taskAction === "filter" ? { mode: "conversation" } : { mode: "operators" },
                expiresAt,
              }).catch(() => undefined)
            )
          )
        }
      }
      return segment
    },
    renderScheduleCreated: async (task, usedCount, quota, conversationKey) => {
      const [
        { buildLarkScheduleCreatedCard, extractScheduleTaskCallbacks },
        { recordCallbackBinding },
      ] = await Promise.all([
        import("./command-cards"),
        import("@/lib/connectors/adapters/_shared/a2ui-mapper"),
      ])
      const segment = buildLarkScheduleCreatedCard(task, usedCount, quota, conversationKey)
      if (conversationKey) {
        const adapterId = conversationKey.split(":")[1]
        if (adapterId) {
          const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000
          await Promise.all(
            extractScheduleTaskCallbacks(segment).map((cb) =>
              recordCallbackBinding({
                adapterId,
                actionId: cb.actionId,
                surfaceId: cb.surfaceId,
                componentId: cb.componentId,
                conversationKey,
                kind: "callback_query",
                payload: cb.payload,
                actorScope:
                  cb.taskAction === "filter" ? { mode: "conversation" } : { mode: "operators" },
                expiresAt,
              }).catch(() => undefined)
            )
          )
        }
      }
      return segment
    },
  },
  closedApprovalSegment: async (state, detail, meta) =>
    (await import("./approval-card")).buildLarkClosedApprovalSegment(state, detail, meta),
  reply: {
    turnLocale: async (text, language) =>
      (await import("./card-kit")).larkReplyLocale(text, language),
    titleFromMessage: true,
    // A completed answer ships as a Card 2.0 result card (header state, the
    // `> 回复：…` quote when native reply-quoting is off, elapsed / initiator /
    // run-link footer). A card survives the serializer only as its request's
    // sole segment, so the list is grouped: contiguous non-card runs keep
    // the combined body, each card goes out as its own interactive message.
    finalGroups: async (segments, context) => {
      const [
        { extractMermaidBlockCodes, splitLarkCardSegments, withLarkResultCard },
        { buildRunDetailsUrl, resolveWebEntryBase },
        { renderMermaidBlockSvg, rasterizeMermaidSvgToPngDataUrl },
        { hasNoLeakingPii, normalizeForRedaction },
      ] = await Promise.all([
        import("./result-card"),
        import("./entry/deep-links"),
        import("./mermaid-diagram"),
        import("@cognia/redact"),
      ])
      const mermaidImages: Record<number, string> = {}
      const combinedText = segments
        .filter(
          (s): s is Extract<typeof s, { type: "text" | "markdown" }> =>
            s.type === "text" || s.type === "markdown"
        )
        .map((s) => (s.type === "markdown" ? s.md : s.text))
        .join("\n\n")
      const mermaidBlocks = extractMermaidBlockCodes(combinedText)
      for (let i = 0; i < mermaidBlocks.length && i < 3; i += 1) {
        const block = mermaidBlocks[i]!
        // Never rasterize leaking PII into an opaque PNG before the outbound PII gate.
        if (!hasNoLeakingPii(normalizeForRedaction(block))) continue
        const rendered = renderMermaidBlockSvg(block)
        if (!rendered) continue
        const dataUrl = await rasterizeMermaidSvgToPngDataUrl(
          rendered.svg,
          rendered.width,
          rendered.height
        )
        if (dataUrl) mermaidImages[i] = dataUrl
      }
      let recovery: import("./result-card").LarkResultCardRecovery | undefined
      if (context.status !== "done" && context.conversationKey && context.runId) {
        const { recordCallbackBinding } =
          await import("@/lib/connectors/adapters/_shared/a2ui-mapper")
        const adapterId = (context.presentationAdapter ?? context.receivingAdapter).id
        const surfaceId = `result-recovery:${context.runId}`
        const retryActionId = `result_retry:${context.runId}`
        const newSessionActionId = `result_new_session:${context.runId}`
        const actorScope = context.initiator
          ? { mode: "initiator" as const, allowedUserIds: [context.initiator] }
          : { mode: "operators" as const }
        const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000
        const [retryBound, newSessionBound] = await Promise.all([
          recordCallbackBinding({
            adapterId,
            actionId: retryActionId,
            surfaceId,
            componentId: "retry",
            conversationKey: context.conversationKey,
            kind: "callback_query",
            payload: {
              resultRecovery: "retry",
              runId: context.runId,
              ...(context.locale ? { locale: context.locale } : {}),
            },
            actorScope,
            expiresAt,
          })
            .then(() => true)
            .catch(() => false),
          recordCallbackBinding({
            adapterId,
            actionId: newSessionActionId,
            surfaceId,
            componentId: "new_session",
            conversationKey: context.conversationKey,
            kind: "help_quick_command",
            payload: { action: { type: "control", value: "/new" } },
            actorScope,
            expiresAt,
          })
            .then(() => true)
            .catch(() => false),
        ])
        if (retryBound || newSessionBound) {
          recovery = {
            kind: context.status === "interrupted" ? "interrupted" : "execution",
            ...(retryBound
              ? {
                  retryValue: {
                    actionId: retryActionId,
                    surfaceId,
                    componentId: "retry",
                    action: "retry",
                  },
                }
              : {}),
            ...(newSessionBound
              ? {
                  newSessionValue: {
                    actionId: newSessionActionId,
                    surfaceId,
                    componentId: "new_session",
                    action: "new_session",
                  },
                }
              : {}),
            diagnostics: `run_id: ${context.runId}\nstatus: ${context.status}`,
          }
        }
      }
      const carded = withLarkResultCard(segments, {
        presentation: context.presentationAdapter?.settings?.cardPresentation,
        status: context.status,
        quote: context.quote,
        elapsedMs: context.elapsedMs,
        // Naming the asker tells a group who the answer is for; in a private
        // chat it only mentions the reader to themselves.
        initiatorOpenId:
          !context.privateChat && /^ou_[A-Za-z0-9]+$/.test(context.initiator)
            ? context.initiator
            : undefined,
        locale: context.locale,
        detailsUrl:
          buildRunDetailsUrl(context.runId, resolveWebEntryBase(context.receivingAdapter)) ??
          undefined,
        fallbackAnswer: context.fallbackAnswer,
        ...(Object.keys(mermaidImages).length > 0 ? { mermaidImages } : {}),
        ...(recovery ? { recovery } : {}),
      })
      const groups = splitLarkCardSegments(carded)
      // An empty list keeps the default single enqueue.
      return groups.length > 0 ? groups : undefined
    },
    failureCard: async (context) => {
      const [
        { buildLarkResultCardSegment },
        { chineseHalf },
        { escapeLarkCardText },
        { recordCallbackBinding },
        { getAdapterInstance },
        { buildRunDetailsUrl, resolveWebEntryBase },
      ] = await Promise.all([
        import("./result-card"),
        import("./command-cards"),
        import("./card-kit"),
        import("@/lib/connectors/adapters/_shared/a2ui-mapper"),
        import("@/lib/db/adapter-instances"),
        import("./entry/deep-links"),
      ])
      const adapter = await getAdapterInstance(context.adapterId).catch(() => undefined)
      const surfaceId = `result-failure:${context.runId ?? crypto.randomUUID().slice(0, 8)}`
      const actorScope = context.initiator
        ? { mode: "initiator" as const, allowedUserIds: [context.initiator] }
        : { mode: "operators" as const }
      const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000
      const retryActionId = context.runId ? `result_retry:${context.runId}` : undefined
      const newSessionActionId = `result_new_session:${surfaceId}`
      const [retryBound, newSessionBound] = await Promise.all([
        retryActionId && context.runId
          ? recordCallbackBinding({
              adapterId: context.adapterId,
              actionId: retryActionId,
              surfaceId,
              componentId: "retry",
              conversationKey: context.conversationKey,
              kind: "callback_query",
              payload: {
                resultRecovery: "retry",
                runId: context.runId,
                ...(context.locale ? { locale: context.locale } : {}),
              },
              actorScope,
              expiresAt,
            })
              .then(() => true)
              .catch(() => false)
          : Promise.resolve(false),
        recordCallbackBinding({
          adapterId: context.adapterId,
          actionId: newSessionActionId,
          surfaceId,
          componentId: "new_session",
          conversationKey: context.conversationKey,
          kind: "help_quick_command",
          payload: { action: { type: "control", value: "/new" } },
          actorScope,
          expiresAt,
        })
          .then(() => true)
          .catch(() => false),
      ])
      const isEnglish = Boolean(context.locale && /^en\b/i.test(context.locale))
      const rawBody = isEnglish ? context.body.trim() : chineseHalf(context.body)
      const rawTitle = isEnglish ? context.title.trim() : chineseHalf(context.title)
      return buildLarkResultCardSegment({
        answer: escapeLarkCardText(rawBody || rawTitle),
        status: "error",
        presentation: adapter?.settings?.cardPresentation,
        quote: context.quote,
        initiatorOpenId:
          !context.privateChat && /^ou_[A-Za-z0-9]+$/.test(context.initiator)
            ? context.initiator
            : undefined,
        locale: context.locale,
        ...(context.runId
          ? {
              detailsUrl:
                buildRunDetailsUrl(context.runId, resolveWebEntryBase(adapter)) ?? undefined,
            }
          : {}),
        ...(retryBound || newSessionBound
          ? {
              recovery: {
                kind: "execution",
                ...(retryBound && retryActionId
                  ? {
                      retryValue: {
                        actionId: retryActionId,
                        surfaceId,
                        componentId: "retry",
                        action: "retry",
                      },
                    }
                  : {}),
                ...(newSessionBound
                  ? {
                      newSessionValue: {
                        actionId: newSessionActionId,
                        surfaceId,
                        componentId: "new_session",
                        action: "new_session",
                      },
                    }
                  : {}),
                ...(context.runId
                  ? { diagnostics: `run_id: ${context.runId}\nstatus: error` }
                  : {}),
              },
            }
          : {}),
      })
    },
    retriedCard: async (locale) =>
      (await import("./result-card")).buildLarkRetriedResultSegment(locale),
  },
  principals: {
    resolve: async (input) => (await import("./principal/resolve")).resolveLarkPrincipal(input),
    resolveInbound: async (input) =>
      (await import("./principal/inbound")).resolveLarkInboundPrincipal(input),
    handleUnresolved: async (event, adapterRow, resolution, inboundJobId) =>
      (await import("./principal/unbound")).handleUnresolvedPrincipal(
        event,
        adapterRow,
        resolution,
        inboundJobId
      ),
  },
  // A Feishu sign-in records its subject on the person's principals; a
  // sign-out or takeover unlinks the ones the binding admitted.
  principalLinks: {
    attachSignIn: async (input) =>
      (await import("./principal/login-link")).attachSignInToFeishuPrincipals(input),
    unlinkSelfBound: async (input) =>
      (await import("./principal/login-link")).unlinkSelfBoundPrincipals(input),
  },
  // ADR-0243: a group answer narrowed to one person goes as an ephemeral card
  // only they see when every segment is text, else as a direct message.
  personalDelivery: {
    requestAudience: (adapterId, request) => {
      const ephemeral = request.metadata?.larkEphemeral
      return ephemeral
        ? {
            kind: "person",
            person: {
              kind: "platform",
              platform: "lark",
              adapterId,
              remoteUserId: ephemeral.recipientOpenId,
            },
          }
        : undefined
    },
    narrowInConversation: async ({ adapter, conversation, person, segments, metadata }) => {
      if (
        !adapter.meta.capabilities.includes("send.ephemeral") ||
        !LARK_OPEN_ID.test(person.remoteUserId)
      )
        return undefined
      // Ephemeral supports cards only. Preserve all content; attachments require a DM.
      const text = segments.map((segment) =>
        segment.type === "text"
          ? segment.text
          : segment.type === "markdown"
            ? segment.md
            : undefined
      )
      if (!text.every((value) => value !== undefined)) return undefined
      const { buildConversationKey } =
        await import("@cognia/plugin-contract/types/connectors/event")
      return {
        conversationKey: buildConversationKey("lark", adapter.id, conversation.remoteChatId),
        request: {
          conversationRef: {
            platform: "lark",
            adapterId: adapter.id,
            channelId: conversation.remoteChatId,
          },
          segments: [
            {
              type: "card",
              card: {
                kind: "lark",
                payload: {
                  schema: "2.0",
                  config: {
                    update_multi: true,
                    width_mode: "fill",
                    summary: { content: "仅你可见 · 私密摘要" },
                  },
                  body: {
                    padding: "12px 16px 14px 16px",
                    vertical_spacing: "8px",
                    elements: [{ tag: "markdown", content: text.join("\n\n") }],
                  },
                },
              },
            },
          ],
          metadata: { ...metadata, larkEphemeral: { recipientOpenId: person.remoteUserId } },
        },
      }
    },
    narrowToDirect: async ({ adapter, person, segments, metadata }) => {
      if (!LARK_OPEN_ID.test(person.remoteUserId)) return undefined
      const { buildConversationKey } =
        await import("@cognia/plugin-contract/types/connectors/event")
      return {
        conversationKey: buildConversationKey("lark", adapter.id, person.remoteUserId),
        request: {
          conversationRef: {
            platform: "lark",
            adapterId: adapter.id,
            channelId: person.remoteUserId,
          },
          segments,
          metadata,
        },
      }
    },
    // The disclosure buttons join the ephemeral card itself, which is the
    // only message its person sees.
    appendPrivateSurface: async ({ adapterId, conversationKey, surfaceId, surface, request }) => {
      if (!request.metadata.larkEphemeral) return false
      const { buildLarkA2UICard } = await import("./card")
      const card = await buildLarkA2UICard({ adapterId, conversationKey, surfaceId, surface })
      const actions = JSON.parse(card.content) as { body: { elements: unknown[] } }
      const first = request.segments[0]
      if (first?.type !== "card" || first.card.kind !== "lark")
        throw new Error("PERSONAL_DISCLOSURE_EPHEMERAL_CARD_REQUIRED")
      const payload = first.card.payload as { body: { elements: unknown[] } }
      payload.body.elements.push(...actions.body.elements)
      return true
    },
  },
  // Rosters read before revision 1 counted only human members, so the count
  // understates the room: show the list as partial until it is read again.
  roomRoster: {
    staleBefore: 1,
    legacyDisplay: (roster: ConversationRoomRoster) => ({
      tier: "partial",
      members: roster.members,
      readAt: roster.readAt,
    }),
  },
  runPresentation: {
    // The milestone is a result card (state header, elapsed / details footer)
    // rather than a bare markdown bubble. The projected snapshot is already
    // PII-safe, so its timeline and run link go straight into the card body.
    milestone: async (snapshot, { adapter, timeline }) => {
      const [{ buildLarkResultCardSegment }, { resolveWebEntryBase }] = await Promise.all([
        import("./result-card"),
        import("./entry/deep-links"),
      ])
      const base = resolveWebEntryBase()
      return buildLarkResultCardSegment({
        locale: snapshot.locale,
        presentation: adapter?.settings?.cardPresentation,
        answer: timeline,
        status: cardStatus(snapshot.status),
        elapsedMs: snapshot.elapsedMs,
        ...(base && snapshot.detailsUrl ? { detailsUrl: `${base}${snapshot.detailsUrl}` } : {}),
      })
    },
    fallback: async (snapshot, adapter) => {
      const [{ buildLarkRunFallbackSegment }, { resolveWebEntryBase }] = await Promise.all([
        import("./run-presentation/driver"),
        import("./entry/deep-links"),
      ])
      return buildLarkRunFallbackSegment(
        snapshot,
        resolveWebEntryBase(adapter),
        adapter?.settings?.cardPresentation
      )
    },
  },
}
