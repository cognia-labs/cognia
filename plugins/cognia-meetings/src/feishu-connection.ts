import type { AuthConnectionRef, PluginContext } from "@cognia/plugin-sdk"
import {
  FEISHU_AUTH_PROVIDER_ID,
  FEISHU_AUTH_SERVICE,
  FEISHU_BOT_JOIN_SCOPES,
  FEISHU_BOT_MESSAGE_SCOPES,
  FEISHU_MEETING_MESSAGE_OPERATIONS,
  FEISHU_MEETING_READ_OPERATIONS,
  FEISHU_MEETING_WRITE_OPERATIONS,
  INTEGRATION_ID,
} from "./env"
import { FeishuMeetingClient } from "./feishu-api"
import {
  listFilteredConnections,
  requestConsumerGrant,
  selectFilteredConnection,
  type ExtendedAuthConnectionMetadata,
} from "./host-compat"
import { MeetingError } from "./types"

export type FeishuMeetingConnectionHost = Pick<PluginContext, "auth" | "integrations">

export interface BotConnectionSummary {
  ref: AuthConnectionRef
  providerId: string
  issuer: string
  accountLabel: string
  tenantLabel?: string
  botDisplayName?: string
  status: ExtendedAuthConnectionMetadata["status"]
  revision: number
  scopes: string[]
  integrationAccountId?: string
}

/**
 * List ONLY Feishu/Lark `bot` connections (`principalKind: "bot"`).
 * User OAuth connections from feishu-calendar are explicitly excluded so bot
 * attendance can never silently borrow a user token.
 */
export async function listFeishuBotConnections(
  ctx: FeishuMeetingConnectionHost
): Promise<BotConnectionSummary[]> {
  const [connections, accounts] = await Promise.all([
    listFilteredConnections(ctx, {
      service: FEISHU_AUTH_SERVICE,
      principalKind: "bot",
      method: "client-credentials",
    }),
    ctx.integrations.listAccounts(INTEGRATION_ID).catch(() => []),
  ])

  return connections
    .filter((conn) => conn.principalKind === "bot")
    .map((conn) => {
      const bound = accounts.find((acc) => acc.connectionId === conn.ref)
      return {
        ref: conn.ref,
        providerId: conn.providerId,
        issuer: conn.issuer,
        accountLabel: conn.accountLabel,
        tenantLabel: conn.tenantLabel,
        status: conn.status,
        revision: conn.revision,
        scopes: [...conn.scopes],
        integrationAccountId: bound?.id,
      }
    })
}

/**
 * Interactive foreground bot connection + explicit consumer grant request.
 * Uses the Host's `principalKind: "bot"` + `method: "client-credentials"` filter.
 */
export async function connectAndGrantFeishuBot(
  ctx: FeishuMeetingConnectionHost,
  options: { includeSendText?: boolean } = {}
): Promise<BotConnectionSummary | null> {
  const requestedScopes = [
    ...FEISHU_BOT_JOIN_SCOPES,
    ...(options.includeSendText ? FEISHU_BOT_MESSAGE_SCOPES : []),
  ]
  const selected = await selectFilteredConnection(ctx, {
    service: FEISHU_AUTH_SERVICE,
    scopes: requestedScopes,
    principalKind: "bot",
    method: "client-credentials",
    interactive: true,
  })
  if (!selected) return null
  if (selected.principalKind !== "bot") {
    throw new MeetingError(
      "principal-mismatch",
      "Selected Feishu connection is not a bot principal; user tokens cannot be used for bot attendance."
    )
  }

  const readGrant = await requestConsumerGrant(
    ctx,
    selected.ref,
    FEISHU_MEETING_READ_OPERATIONS,
    FEISHU_BOT_JOIN_SCOPES
  )
  if (!readGrant.granted) {
    throw new MeetingError(
      "needs-grant",
      `Consumer read grant was not approved (${readGrant.reason ?? "denied"}).`
    )
  }

  const writeGrant = await requestConsumerGrant(
    ctx,
    selected.ref,
    FEISHU_MEETING_WRITE_OPERATIONS,
    FEISHU_BOT_JOIN_SCOPES
  )
  if (!writeGrant.granted) {
    throw new MeetingError(
      "needs-grant",
      `Consumer write grant was not approved (${writeGrant.reason ?? "denied"}).`
    )
  }

  if (options.includeSendText) {
    const msgGrant = await requestConsumerGrant(
      ctx,
      selected.ref,
      FEISHU_MEETING_MESSAGE_OPERATIONS,
      FEISHU_BOT_MESSAGE_SCOPES
    )
    if (!msgGrant.granted) {
      throw new MeetingError(
        "needs-grant",
        `Consumer send-text grant was not approved (${msgGrant.reason ?? "denied"}).`
      )
    }
  }

  const integrationAccountId = await ensureIntegrationAccountForBot(ctx, selected)
  const botInfo = await probeBotDisplayName(ctx, integrationAccountId, selected.issuer)

  return {
    ref: selected.ref,
    providerId: selected.providerId,
    issuer: selected.issuer,
    accountLabel: selected.accountLabel,
    tenantLabel: selected.tenantLabel,
    botDisplayName: botInfo.appName,
    status: selected.status,
    revision: selected.revision,
    scopes: [...selected.scopes],
    integrationAccountId,
  }
}

/**
 * Ensure an IntegrationAccount row exists and is bound to the chosen bot connectionRef.
 */
export async function ensureIntegrationAccountForBot(
  ctx: FeishuMeetingConnectionHost,
  connection: Pick<
    ExtendedAuthConnectionMetadata,
    "ref" | "providerId" | "accountLabel" | "principalKind"
  >
): Promise<string> {
  if (connection.principalKind !== "bot") {
    throw new MeetingError("principal-mismatch", "Meeting bot account requires a bot connection.")
  }
  const existing = (await ctx.integrations.listAccounts(INTEGRATION_ID)).find(
    (account) => account.connectionId === connection.ref
  )
  if (existing) {
    if (!existing.enabled) {
      await ctx.integrations.updateAccount(existing.id, { enabled: true })
    }
    return existing.id
  }
  const created = await ctx.integrations.createAccount({
    integrationId: INTEGRATION_ID,
    providerId: connection.providerId || FEISHU_AUTH_PROVIDER_ID,
    connectionId: connection.ref,
    authSessionId: connection.ref,
    remoteAccountId: connection.ref,
    label: connection.accountLabel,
  })
  return created.id
}

/**
 * Verify that the bound bot connection is still connected, has principalKind="bot",
 * and matches expected revision/issuer before any outbound side effect.
 */
export async function verifyBoundBotConnection(
  ctx: FeishuMeetingConnectionHost,
  expected: {
    connectionRef: string
    expectedAccountId?: string
    expectedRevision?: number
    expectedIssuer?: string
  }
): Promise<{ connection: ExtendedAuthConnectionMetadata; integrationAccountId: string }> {
  const rows = await listFilteredConnections(ctx, {
    service: FEISHU_AUTH_SERVICE,
    principalKind: "bot",
  })
  const connection = rows.find((row) => row.ref === expected.connectionRef)
  if (!connection) {
    throw new MeetingError(
      "needs-grant",
      "Bound Feishu bot connection is missing, disconnected, or no longer visible."
    )
  }
  if (connection.principalKind !== "bot") {
    throw new MeetingError("principal-mismatch", "Bound connection is not a Feishu bot principal.")
  }
  if (connection.status !== "connected") {
    throw new MeetingError(
      "needs-grant",
      `Bound Feishu bot connection status is "${connection.status}"; re-authorization required.`
    )
  }
  if (
    expected.expectedRevision !== undefined &&
    connection.revision !== expected.expectedRevision
  ) {
    throw new MeetingError(
      "revision-conflict",
      `Connection revision changed (${expected.expectedRevision} -> ${connection.revision}); re-confirm before continuing.`
    )
  }
  if (expected.expectedIssuer && connection.issuer !== expected.expectedIssuer) {
    throw new MeetingError("principal-mismatch", "Bound Feishu connection issuer changed.")
  }
  // Background work must never create, re-enable, or silently rebind an account.
  const account = (await ctx.integrations.listAccounts(INTEGRATION_ID)).find(
    (candidate) =>
      candidate.enabled &&
      candidate.connectionId === connection.ref &&
      (!("expectedAccountId" in expected) || candidate.id === expected.expectedAccountId)
  )
  if (!account) {
    throw new MeetingError("needs-grant", "Bound Feishu bot account is disabled or missing.")
  }
  return { connection, integrationAccountId: account.id }
}

export async function probeBotDisplayName(
  ctx: Pick<PluginContext, "integrations">,
  integrationAccountId: string,
  issuer: string,
  signal?: AbortSignal
): Promise<{ appName?: string; openId?: string }> {
  const client = new FeishuMeetingClient(
    (url, init) => ctx.integrations.authenticatedRequest(integrationAccountId, url, init),
    issuer,
    signal
  )
  return client.getBotInfo().catch(() => ({}))
}
