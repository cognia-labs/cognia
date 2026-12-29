/**
 * What a backup carries of a platform conversation's settings
 * (`conversationOverrides`): how it is answered, by whom, and how the inbox
 * files it. Both writers and both readers go through this file.
 *
 * The row also holds what must not travel. A permission is given on one device
 * for the accounts and people it has, so a restore never brings one back. Reply
 * deadlines and the member list belong to the moment they were read.
 */
import type { ChatSession } from "@cognia/agent-config-types"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import type { CogniaDB } from "@/lib/db/schema"
import { announceRestoredRows } from "@/lib/sync/restored-rows"
import type { ImportOptions, ImportSummary } from "./types"

type Field = keyof ConversationOverrideRow
/**
 * `true`: carried. `false`: stays on the device. A function: carried unless the
 * value permits something the default does not.
 */
type Rule = boolean | ((value: unknown) => boolean)

const unlessGranted: Rule = (value) => value === false

/** Every field of the row, so a new one has to be decided on here. */
const FIELDS: Record<Field, Rule> = {
  id: true,
  conversationKey: true,
  sessionId: true,
  projectId: true,
  createdAt: true,
  updatedAt: true,

  mode: true,
  modeForcedBy: true,
  autonomy: true,
  engagement: true,
  inboundActivationPolicy: true,
  groupAutoSpeak: true,
  activeRunDispatchMode: true,
  activationTtlMs: true,
  trigger: true,

  characterId: true,
  characterDisabled: true,
  characterTeamId: true,
  memberBotAdapterIds: true,
  squadId: true,
  squadDisabled: true,
  workflowId: true,
  workflowDisabled: true,
  activeSessionId: true,
  providerOverride: true,
  modelOverride: true,
  reasoningOverride: true,
  issueProjectId: true,

  a2uiEnabled: true,
  allowOcr: true,
  allowedBuiltInSkillIds: true,
  liveActivity: true,
  appendActivity: true,
  replyQuoting: true,
  quietHours: true,
  muted: true,
  automationPaused: true,

  pinned: true,
  archived: true,
  lastReadAt: true,
  status: true,
  snoozeUntil: true,
  assignee: true,
  assigneeKind: true,
  routingSource: true,
  assignmentPreviousMode: true,
  assignmentPreviousAutonomy: true,
  assignmentPreviousEngagement: true,
  assignmentPreviousRouting: true,
  labelIds: true,
  slaResponseMinutes: true,
  escalation: true,

  mediaModelGrant: false,
  allowComputerUse: unlessGranted,
  allowGoalDriving: unlessGranted,
  allowScheduleTools: unlessGranted,
  proactivePush: unlessGranted,
  qqDeveloperAdminGroup: unlessGranted,
  requireHitlForWrites: (value) => value === true,
  approvalMode: (value) => value === "prompt",
  authority: (value) => value === "plan" || value === "default",

  automationCancelledBefore: false,
  statusOperationId: false,
  firstResponseDueAt: false,
  nextResponseDueAt: false,
  slaInboundMessageId: false,
  slaFollowUps: false,
  firstRespondedAt: false,
  escalatedStep: false,
  escalatedAt: false,
  escalationActions: false,
  roomRoster: false,
  roomRosterAttemptAt: false,
}

function isCarried(field: string, value: unknown): boolean {
  const rule = Object.hasOwn(FIELDS, field) ? FIELDS[field as Field] : false
  return typeof rule === "function" ? rule(value) : rule
}

function pick(
  row: ConversationOverrideRow,
  keep: (field: string, value: unknown) => boolean
): Partial<ConversationOverrideRow> {
  return Object.fromEntries(
    Object.entries(row).filter(([field, value]) => value !== undefined && keep(field, value))
  )
}

/** The chats an export carries, and through them the conversations it knows. */
export class ExportedConversations {
  private readonly sessionIds = new Set<string>()
  private readonly keys = new Set<string>()

  add(session: Pick<ChatSession, "id" | "platformBinding">): void {
    this.sessionIds.add(session.id)
    if (session.platformBinding) this.keys.add(session.platformBinding.conversationKey)
  }

  /** The chat a row was made with can be gone while a later one of the conversation is not. */
  has(row: ConversationOverrideRow): boolean {
    return this.sessionIds.has(row.sessionId) || this.keys.has(row.conversationKey)
  }

  /** The row as a backup holds it. */
  portable(row: ConversationOverrideRow): ConversationOverrideRow {
    const carried = pick(row, isCarried) as ConversationOverrideRow
    if (carried.activeSessionId && !this.sessionIds.has(carried.activeSessionId))
      delete carried.activeSessionId
    return carried
  }
}

/**
 * Write a backup's conversation settings, after its chats. Runs in the caller's
 * transaction over `conversationOverrides`, `sessions` and `syncTombstones`.
 *
 * A conversation has one row, so where it has settings here already only
 * `overwrite` replaces them, and leaves what the backup does not carry. The ids
 * a row names are used as they are: a restore copies a row only when the
 * original is here, and the conversation stays with the original.
 */
export async function restoreConversationSettings(
  db: CogniaDB,
  rows: readonly ConversationOverrideRow[] | undefined,
  options: Pick<ImportOptions, "mergeStrategy">,
  summary: ImportSummary
): Promise<void> {
  if (!rows?.length) return
  const count = (kind: "added" | "overwritten" | "skipped") => {
    summary[kind].conversationOverrides = (summary[kind].conversationOverrides ?? 0) + 1
  }
  const written: string[] = []
  for (const incoming of rows) {
    const session =
      typeof incoming?.conversationKey === "string"
        ? ((await db.sessions.get(String(incoming.sessionId))) ??
          (await db.sessions
            .where("platformConversationKey")
            .equals(incoming.conversationKey)
            .last()))
        : undefined
    // The chat was deleted here, or left out of the restore.
    if (!session) {
      count("skipped")
      continue
    }
    const existing = await db.conversationOverrides
      .where("conversationKey")
      .equals(incoming.conversationKey)
      .first()
    if (existing && options.mergeStrategy !== "overwrite") {
      count("skipped")
      continue
    }
    const row = {
      // A backup does not say which grants it left out, so what is set here about
      // those stays. The restored status is nobody's last operation: no Undo applies.
      ...(existing
        ? pick(
            existing,
            (field) => FIELDS[field as Field] !== true && field !== "statusOperationId"
          )
        : {}),
      ...pick(incoming, isCarried),
      sessionId: session.id,
    } as ConversationOverrideRow
    if (existing) {
      row.id = existing.id
      row.createdAt = existing.createdAt
    } else if (await db.conversationOverrides.get(row.id)) {
      row.id = `cov_${crypto.randomUUID()}`
    }
    if (session.projectId) row.projectId = session.projectId
    else delete row.projectId
    await db.conversationOverrides.put(row)
    written.push(row.id)
    count(existing ? "overwritten" : "added")
  }
  await announceRestoredRows(db, "conversationOverrides", written)
}
