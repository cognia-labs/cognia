export const PLUGIN_ID = "cognia-meetings"
export const INTEGRATION_ID = "feishu-meetings"
export const FEISHU_AUTH_SERVICE = "auth.feishu"
export const FEISHU_AUTH_PROVIDER_ID = "feishu-user-oauth"

/** Minimum Feishu bot scopes for VC join/leave/events; tenant read is required by feishu-auth describe(). */
export const FEISHU_BOT_JOIN_SCOPES = ["vc:meeting.bot.join:write"] as const
export const FEISHU_BOT_MESSAGE_SCOPES = ["vc:meeting.message:write"] as const

export const FEISHU_MEETING_READ_OPERATIONS = [
  `${INTEGRATION_ID}.fetchPage`,
  `${INTEGRATION_ID}.inspectActive`,
  `${INTEGRATION_ID}.request.GET`,
] as const

export const FEISHU_MEETING_WRITE_OPERATIONS = [
  `${INTEGRATION_ID}.join`,
  `${INTEGRATION_ID}.leave`,
  `${INTEGRATION_ID}.request.POST`,
] as const

export const FEISHU_MEETING_MESSAGE_OPERATIONS = [
  `${INTEGRATION_ID}.sendText`,
  `${INTEGRATION_ID}.sendReaction`,
] as const

export const ALLOWED_EXTERNAL_SCHEMES = ["feishu", "lark", "zoommtg", "wemeet", "msteams"] as const

/** Exact Feishu VC reaction emoji keys supported by /open-apis/vc/v1/bots/messages. */
export const FEISHU_VC_REACTIONS = [
  { key: "VC_SoundsClear", labelKey: "reaction.soundsClear" },
  { key: "VC_LooksGood", labelKey: "reaction.looksGood" },
  { key: "VC_NoSound", labelKey: "reaction.noSound" },
  { key: "VC_CanNotSee", labelKey: "reaction.canNotSee" },
  { key: "THUMBSUP", labelKey: "reaction.thumbsUp" },
  { key: "LOVE", labelKey: "reaction.love" },
] as const

export type FeishuVcReactionKey = (typeof FEISHU_VC_REACTIONS)[number]["key"]

export const SCHEDULE_LATE_EXPIRY_MS = 10 * 60 * 1000
export const SCHEDULE_REMINDER_WINDOW_MS = 5 * 60 * 1000

export const DEFAULT_CONFIG = {
  pollIntervalSeconds: 5,
  defaultDeadlineMinutes: 120,
  lobbyTimeoutMinutes: 5,
  maxPagesPerPoll: 20,
  maxPollBudgetMs: 5_000,
  maxRawBytesPerSession: 50 * 1024 * 1024,
  rawRetentionHours: 24,
  transcriptRetentionDays: 7,
  summaryRetentionDays: 30,
  allowSendText: false,
} as const

export type MeetingPluginConfig = {
  pollIntervalSeconds: number
  defaultDeadlineMinutes: number
  lobbyTimeoutMinutes: number
  maxPagesPerPoll: number
  maxPollBudgetMs: number
  maxRawBytesPerSession: number
  rawRetentionHours: number
  transcriptRetentionDays: number
  summaryRetentionDays: number
  allowSendText: boolean
}

export const DEXIE_TABLES = {
  sessions: "sessions",
  operations: "operations",
  sourceEvents: "sourceEvents",
  transcriptSegments: "transcriptSegments",
  artifacts: "artifacts",
  eventOutbox: "eventOutbox",
  schedules: "schedules",
} as const

export const SECRET_KEY_PREFIX = "meeting-pin:"
