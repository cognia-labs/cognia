/**
 * Feishu's native `/` command panel for a Lark bot.
 *
 * Feishu (PC 7.70+, mobile 7.71+) lists an app's registered slash commands
 * when a user types `/` in a chat with its bot, and posts the chosen command
 * back as an ordinary text message. So the panel needs no handler of its own:
 * every command it offers is one `commands/dispatch.ts` already answers. What
 * it needs is the list, which lives on Feishu per app and is written through
 * `/open-apis/application/v7/app_slash_commands`.
 *
 * {@link syncLarkSlashCommands} makes that list match the control-command
 * registry: it creates what is missing and rewrites a description or icon
 * that drifted. A command it did not put there is left alone, so an operator
 * may register their own next to ours. The adapter runs it on every start
 * (`index.ts`), best effort: without the `application:app_slash_command:read`
 * and `:write` scopes Feishu refuses it, and the bot works exactly as before,
 * typed commands included.
 *
 * Reference: open.feishu.cn/document/mcp_open_tools/agent-best-practices/
 * agent-supports-slash-commands (create/list/PATCH/DELETE, `command` without
 * the slash, `description.default_value` required, 100 commands per app, a
 * client-side delay of a few minutes before a change shows).
 */

import { CONTROL_COMMAND_SPECS, type ControlCommandName } from "@/lib/connectors/commands/registry"
import { COMMAND_DESCRIPTIONS } from "@/lib/connectors/commands/render"
import { classifyScopeError } from "./http"

export const LARK_SLASH_COMMANDS_PATH = "/application/v7/app_slash_commands"
export const LARK_SLASH_READ_SCOPE = "application:app_slash_command:read"
export const LARK_SLASH_WRITE_SCOPE = "application:app_slash_command:write"

/** One icon per command, from the documented `icon_key` list. */
const ICONS: Record<ControlCommandName, string> = {
  help: "promptword_outlined",
  commands: "toolbar-more-ai_outlined",
  status: "diagnosis-ai_outlined",
  sessions: "chat-ai_outlined",
  dir: "folder_outlined",
  new: "add-chat-ai_outlined",
  switch: "ai-trans-switch_outlined",
  resume: "waiting_outlined",
  automation: "ai-style_outlined",
  mode: "ai-style_outlined",
  model: "ai-agent_outlined",
  reasoning: "ai-deepthink_outlined",
  character: "member_outlined",
  team: "robot_outlined",
  workflow: "dynamic-layout_outlined",
  agent: "ai-functions_outlined",
  goal: "flag_outlined",
  tasks: "calendar-line_outlined",
  schedule: "ai-reminder_outlined",
  handoff: "raisehand_outlined",
  delegate: "sent_outlined",
  auth: "member_outlined",
  bind: "member_outlined",
}

export interface LarkSlashCommandDescription {
  default_value: string
  i18n: { zh_cn: string; en_us: string }
  icon: { icon_key: string }
}

export interface LarkSlashCommand {
  /** The command word, without the slash. */
  command: string
  description: LarkSlashCommandDescription
}

/** What Feishu should list: every control command, described in both languages. */
export function larkSlashCommandManifest(): LarkSlashCommand[] {
  return CONTROL_COMMAND_SPECS.map((spec) => {
    const { zh, en } = COMMAND_DESCRIPTIONS[spec.name]
    return {
      command: spec.name,
      description: {
        default_value: zh,
        i18n: { zh_cn: zh, en_us: en },
        icon: { icon_key: ICONS[spec.name] },
      },
    }
  })
}

/**
 * An item `GET app_slash_commands` returns. The documented response puts the
 * icon beside the description, while create and PATCH take it inside; either
 * is read.
 */
interface RegisteredLarkSlashCommand {
  command_id?: string
  command?: string
  description?: {
    default_value?: string
    i18n?: { zh_cn?: string; en_us?: string }
    icon?: { icon_key?: string }
  }
  icon?: { icon_key?: string }
}

export type LarkSlashRequest = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown
) => Promise<unknown>

export interface LarkSlashSyncResult {
  created: string[]
  updated: string[]
  unchanged: string[]
  deleted: string[]
  failed: Array<{ command: string; reason: string }>
  /**
   * Authoritative command name → remote `command_id` ownership map after sync
   * (IM09). Callers persist this so future syncs/removals never overwrite or
   * delete an operator's manually created command sharing the same name.
   */
  managedCommandIds?: Record<string, string>
  /** Pre-existing remote commands sharing a manifest name that Cognia does not own (IM09). */
  conflicts?: Array<{ command: string; commandId?: string }>
}

export interface LarkSlashRemoveResult {
  deleted: string[]
  failed: Array<{ command: string; reason: string }>
}

export interface SyncLarkSlashOptions {
  /**
   * Command names previously published by Cognia. Any name present here that
   * is no longer in `manifest` will be pruned via DELETE while leaving
   * operator-defined custom commands untouched (F13).
   */
  previouslyManaged?: readonly string[]
  /**
   * Map of command name → Feishu `command_id` created/owned by Cognia (IM09).
   * When supplied, pre-existing commands with a different `command_id` (and
   * non-matching descriptor) are treated as operator-owned conflicts and are
   * never patched or deleted.
   */
  managedCommandIds?: Readonly<Record<string, string>>
}

export interface RemoveLarkSlashOptions {
  /**
   * Command names owned by Cognia to revoke. Defaults to the current built-in
   * manifest names when omitted (legacy installs before managed-list tracking).
   */
  managedNames?: readonly string[]
  /**
   * Authoritative `command_id` ownership map (IM09). When supplied for a
   * command name, only the matching remote `command_id` is deleted so an
   * operator's manually created command with the same name is preserved.
   */
  managedCommandIds?: Readonly<Record<string, string>>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function matches(registered: RegisteredLarkSlashCommand, wanted: LarkSlashCommand): boolean {
  const description = registered.description
  return (
    description?.default_value === wanted.description.default_value &&
    description?.i18n?.zh_cn === wanted.description.i18n.zh_cn &&
    description?.i18n?.en_us === wanted.description.i18n.en_us &&
    (registered.icon?.icon_key ?? description?.icon?.icon_key) === wanted.description.icon.icon_key
  )
}

/**
 * Bring the app's registered slash commands in line with
 * {@link larkSlashCommandManifest}. Throws when the list itself cannot be read
 * (a missing read scope becomes a `ChatManagementScopeError` naming it). One
 * command Feishu refuses is reported in `failed` and the rest still go
 * through, unless the refusal is the missing write scope, which every other
 * write would hit too.
 */
export async function syncLarkSlashCommands(
  request: LarkSlashRequest,
  manifest: LarkSlashCommand[] = larkSlashCommandManifest(),
  options: SyncLarkSlashOptions = {}
): Promise<LarkSlashSyncResult> {
  let listed: { data?: { items?: RegisteredLarkSlashCommand[] } } | null
  try {
    listed = (await request("GET", LARK_SLASH_COMMANDS_PATH)) as typeof listed
  } catch (error) {
    throw classifyScopeError(error, LARK_SLASH_READ_SCOPE) ?? error
  }
  const registered = new Map<string, RegisteredLarkSlashCommand>()
  for (const item of listed?.data?.items ?? []) {
    if (item.command) registered.set(item.command, item)
  }

  const result: LarkSlashSyncResult = {
    created: [],
    updated: [],
    unchanged: [],
    deleted: [],
    failed: [],
  }
  const hasOwnershipMap = options.managedCommandIds !== undefined
  const ownedIds: Record<string, string> = { ...(options.managedCommandIds ?? {}) }
  const conflicts: Array<{ command: string; commandId?: string }> = []
  const previouslyManagedSet = new Set(options.previouslyManaged ?? [])
  const isOwnedByCognia = (
    name: string,
    existing: RegisteredLarkSlashCommand,
    wanted?: LarkSlashCommand
  ): boolean => {
    if (!hasOwnershipMap) return true
    if (existing.command_id && ownedIds[name] === existing.command_id) return true
    // Legacy migration: before command_id tracking, adopt an already-matching
    // command or a previously-managed name only when no conflicting id is stored.
    if (ownedIds[name] !== undefined) return false
    if (previouslyManagedSet.has(name)) return true
    if (wanted && matches(existing, wanted)) return true
    return false
  }
  let writeScopeBlocked = false
  const wantedNames = new Set(manifest.map((item) => item.command))
  for (const wanted of manifest) {
    const existing = registered.get(wanted.command)
    try {
      if (!existing) {
        const created = (await request("POST", LARK_SLASH_COMMANDS_PATH, wanted)) as {
          data?: { command_id?: string; command?: { command_id?: string } }
        } | null
        const createdId = created?.data?.command_id ?? created?.data?.command?.command_id
        if (createdId) ownedIds[wanted.command] = createdId
        result.created.push(wanted.command)
      } else if (!isOwnedByCognia(wanted.command, existing, wanted)) {
        // IM09: Do not adopt, overwrite, or delete an operator-created command
        // that happens to share a name with a Cognia command.
        conflicts.push({ command: wanted.command, commandId: existing.command_id })
        result.failed.push({
          command: wanted.command,
          reason: "command_name_conflict_not_owned",
        })
      } else if (matches(existing, wanted)) {
        if (existing.command_id) ownedIds[wanted.command] = existing.command_id
        result.unchanged.push(wanted.command)
      } else if (existing.command_id) {
        await request(
          "PATCH",
          `${LARK_SLASH_COMMANDS_PATH}/${encodeURIComponent(existing.command_id)}`,
          { description: wanted.description }
        )
        ownedIds[wanted.command] = existing.command_id
        result.updated.push(wanted.command)
      } else {
        result.failed.push({ command: wanted.command, reason: "registered without a command_id" })
      }
    } catch (error) {
      const scope = classifyScopeError(error, LARK_SLASH_WRITE_SCOPE)
      result.failed.push({ command: wanted.command, reason: errorText(scope ?? error) })
      if (scope) {
        writeScopeBlocked = true
        break
      }
    }
  }

  if (!writeScopeBlocked && options.previouslyManaged?.length) {
    for (const staleName of new Set(options.previouslyManaged)) {
      if (wantedNames.has(staleName)) continue
      const existing = registered.get(staleName)
      if (!existing) {
        delete ownedIds[staleName]
        continue
      }
      if (!isOwnedByCognia(staleName, existing)) {
        conflicts.push({ command: staleName, commandId: existing.command_id })
        delete ownedIds[staleName]
        continue
      }
      if (!existing.command_id) {
        result.failed.push({ command: staleName, reason: "registered without a command_id" })
        continue
      }
      try {
        await request(
          "DELETE",
          `${LARK_SLASH_COMMANDS_PATH}/${encodeURIComponent(existing.command_id)}`
        )
        delete ownedIds[staleName]
        result.deleted.push(staleName)
      } catch (error) {
        const scope = classifyScopeError(error, LARK_SLASH_WRITE_SCOPE)
        result.failed.push({ command: staleName, reason: errorText(scope ?? error) })
        if (scope) break
      }
    }
  }
  if (hasOwnershipMap) {
    result.managedCommandIds = ownedIds
    if (conflicts.length > 0) result.conflicts = conflicts
  }
  return result
}

/**
 * Revoke Cognia-managed slash commands from Feishu when `larkNativeSlash` is
 * turned off, leaving operator-defined custom commands untouched (F13, IM09).
 */
export async function removeLarkSlashCommands(
  request: LarkSlashRequest,
  options: RemoveLarkSlashOptions = {}
): Promise<LarkSlashRemoveResult> {
  const hasOwnershipMap =
    options.managedCommandIds !== undefined && Object.keys(options.managedCommandIds).length > 0
  const targets = new Set(
    options.managedNames !== undefined
      ? options.managedNames
      : hasOwnershipMap
        ? Object.keys(options.managedCommandIds!)
        : CONTROL_COMMAND_SPECS.map((spec) => spec.name)
  )
  const result: LarkSlashRemoveResult = { deleted: [], failed: [] }
  if (targets.size === 0) return result

  let listed: { data?: { items?: RegisteredLarkSlashCommand[] } } | null
  try {
    listed = (await request("GET", LARK_SLASH_COMMANDS_PATH)) as typeof listed
  } catch (error) {
    throw classifyScopeError(error, LARK_SLASH_READ_SCOPE) ?? error
  }
  for (const item of listed?.data?.items ?? []) {
    if (!item.command || !targets.has(item.command)) continue
    if (!item.command_id) {
      result.failed.push({ command: item.command, reason: "registered without a command_id" })
      continue
    }
    // IM09: When ownership IDs are tracked, refuse to delete a remote command
    // whose `command_id` is not owned by Cognia.
    if (options.managedCommandIds !== undefined) {
      const ownedId = options.managedCommandIds[item.command]
      if (
        hasOwnershipMap
          ? ownedId !== item.command_id
          : ownedId !== undefined && ownedId !== item.command_id
      ) {
        continue
      }
    }
    try {
      await request("DELETE", `${LARK_SLASH_COMMANDS_PATH}/${encodeURIComponent(item.command_id)}`)
      result.deleted.push(item.command)
    } catch (error) {
      const scope = classifyScopeError(error, LARK_SLASH_WRITE_SCOPE)
      result.failed.push({ command: item.command, reason: errorText(scope ?? error) })
      if (scope) break
    }
  }
  return result
}
