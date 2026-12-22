import type {
  IntegrationAccountStatusProvider,
  IntegrationActionHandler,
  PluginIntegrationDef,
} from "@cognia/plugin-sdk/api/integration"
import {
  FEISHU_AUTH_SERVICE,
  FEISHU_BOT_JOIN_SCOPES,
  FEISHU_BOT_MESSAGE_SCOPES,
  FEISHU_MEETING_READ_OPERATIONS,
  FEISHU_MEETING_WRITE_OPERATIONS,
  FEISHU_VC_REACTIONS,
  INTEGRATION_ID,
} from "./env"
import { FeishuMeetingClient } from "./feishu-api"
import { MeetingError } from "./types"

const nonEmptyStr = { type: "string", minLength: 1, maxLength: 1024 }
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

export const feishuMeetingsIntegration: PluginIntegrationDef = {
  id: INTEGRATION_ID,
  label: "Feishu Meetings (AI Bot)",
  category: "meetings",
  description:
    "Governed Feishu VC bot attendance, bounded meeting event polling, active inspection, and exact bot leave.",
  authStrategies: [
    {
      id: "connection",
      type: "connection",
      label: "Host Feishu bot connection",
      service: FEISHU_AUTH_SERVICE,
      scopes: [...FEISHU_BOT_JOIN_SCOPES],
      writeScopes: [...FEISHU_BOT_JOIN_SCOPES],
      consumerOperations: {
        read: [...FEISHU_MEETING_READ_OPERATIONS],
        // The Host offers this entire list as one grant. Messaging requires a separate opt-in.
        write: [...FEISHU_MEETING_WRITE_OPERATIONS],
      },
      requestAuth: { type: "bearer" },
    },
  ],
  allowedOrigins: ["https://open.feishu.cn", "https://open.larksuite.com"],
  limitations: ["audioSend", "audioReceive", "nativePushNotifications"],
  resourceKinds: ["meeting"],
  healthProvider: { handler: "checkMeetingHealth" },
  eventTypes: [
    {
      id: "meeting.session.status",
      label: "Meeting session status changed",
      resourceKinds: ["meeting"],
    },
    {
      id: "meeting.artifact.ready",
      label: "Meeting private artifact ready",
      resourceKinds: ["meeting"],
    },
  ],
  actions: [
    {
      id: "join",
      label: "Join Feishu meeting as bot",
      handler: "join",
      inputSchema: obj(
        {
          meetingNumber: nonEmptyStr,
          password: { type: "string", minLength: 1, maxLength: 12 },
          callId: nonEmptyStr,
        },
        ["meetingNumber"]
      ),
      risk: "write",
      idempotency: "none",
      timeoutMs: 15_000,
    },
    {
      id: "leave",
      label: "Leave Feishu meeting (bot only)",
      handler: "leave",
      inputSchema: obj({ meetingId: nonEmptyStr }, ["meetingId"]),
      risk: "write",
      idempotency: "none",
      timeoutMs: 10_000,
    },
    {
      id: "fetchPage",
      label: "Fetch meeting events page",
      handler: "fetchPage",
      inputSchema: obj(
        {
          meetingId: nonEmptyStr,
          pageToken: { type: "string", maxLength: 16384 },
          pageSize: { type: "number", minimum: 20, maximum: 100 },
        },
        ["meetingId"]
      ),
      risk: "read",
      idempotency: "supported",
      timeoutMs: 10_000,
    },
    {
      id: "inspectActive",
      label: "Inspect co-present active meetings for user",
      handler: "inspectActive",
      inputSchema: obj({ userOpenId: nonEmptyStr }, ["userOpenId"]),
      risk: "read",
      idempotency: "supported",
      timeoutMs: 10_000,
    },
    {
      id: "sendText",
      label: "Send in-meeting text message",
      handler: "sendText",
      inputSchema: obj(
        {
          meetingId: nonEmptyStr,
          text: { type: "string", minLength: 1, maxLength: 2000 },
          uuid: nonEmptyStr,
        },
        ["meetingId", "text"]
      ),
      risk: "write",
      idempotency: "none",
      timeoutMs: 10_000,
    },
    {
      id: "sendReaction",
      label: "Send in-meeting reaction",
      handler: "sendReaction",
      inputSchema: obj(
        {
          meetingId: nonEmptyStr,
          emojiType: { type: "string", enum: FEISHU_VC_REACTIONS.map(({ key }) => key) },
          uuid: nonEmptyStr,
        },
        ["meetingId", "emojiType"]
      ),
      risk: "write",
      idempotency: "none",
      timeoutMs: 10_000,
    },
  ],
}

function clientFromContext(
  context: Parameters<IntegrationActionHandler>[1] | Parameters<IntegrationAccountStatusProvider>[0]
): FeishuMeetingClient {
  if (!context.connection) {
    throw new MeetingError("needs-grant", "Feishu bot connection is unavailable.")
  }
  if (context.connection.principalKind !== "bot") {
    throw new MeetingError(
      "principal-mismatch",
      "Feishu meeting actions require a bot connection; user tokens are rejected."
    )
  }
  return new FeishuMeetingClient(
    (url, init) =>
      context.authenticatedRequest(url, { ...init, connectionRef: context.connection!.ref }),
    context.connection.issuer,
    "signal" in context ? context.signal : undefined
  )
}

export const join: IntegrationActionHandler = async (input, context) =>
  clientFromContext(context).joinBot({
    meetingNumber: String(input.meetingNumber),
    ...(typeof input.password === "string" ? { password: input.password } : {}),
    ...(typeof input.callId === "string" ? { callId: input.callId } : {}),
  })

export const leave: IntegrationActionHandler = async (input, context) =>
  clientFromContext(context).leaveBot(String(input.meetingId))

export const fetchPage: IntegrationActionHandler = async (input, context) =>
  clientFromContext(context).fetchEvents({
    meetingId: String(input.meetingId),
    ...(typeof input.pageToken === "string" ? { pageToken: input.pageToken } : {}),
    ...(typeof input.pageSize === "number" ? { pageSize: input.pageSize } : {}),
  })

export const inspectActive: IntegrationActionHandler = async (input, context) =>
  clientFromContext(context).listUserActive(String(input.userOpenId))

function messagingClient(context: Parameters<IntegrationActionHandler>[1]) {
  const client = clientFromContext(context)
  if (!FEISHU_BOT_MESSAGE_SCOPES.every((scope) => context.connection?.scopes.includes(scope))) {
    throw new MeetingError("needs-grant", "Feishu messaging scope is unavailable.")
  }
  return client
}

export const sendText: IntegrationActionHandler = async (input, context) =>
  messagingClient(context).sendText({
    meetingId: String(input.meetingId),
    text: String(input.text),
    ...(typeof input.uuid === "string" ? { uuid: input.uuid } : {}),
  })

export const sendReaction: IntegrationActionHandler = async (input, context) => {
  const reaction = FEISHU_VC_REACTIONS.find(({ key }) => key === input.emojiType)
  if (!reaction) throw new MeetingError("invalid-target", "Unsupported Feishu VC reaction.")
  return messagingClient(context).sendReaction({
    meetingId: String(input.meetingId),
    emojiType: reaction.key,
    ...(typeof input.uuid === "string" ? { uuid: input.uuid } : {}),
  })
}

export const checkMeetingHealth: IntegrationAccountStatusProvider = async (context) => {
  const checkedAt = new Date().toISOString()
  try {
    const client = clientFromContext(context)
    await client.getBotInfo()
    return { health: "healthy", checkedAt, lastHealthyAt: checkedAt }
  } catch (error) {
    const code = error instanceof MeetingError ? error.code : "meeting-unavailable"
    return {
      health: "degraded",
      checkedAt,
      code,
      recoveryAction:
        code === "needs-grant" || code === "principal-mismatch" ? "reauthorize" : "retry",
    }
  }
}
