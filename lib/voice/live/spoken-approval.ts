/**
 * What a parked tool request asks for, and whether a spoken yes may allow it
 * (ADR-0290 §6). Pure rules. Whatever they do not know needs a click.
 */

import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import { resolvePermission } from "@cognia/plugin-contract/lib/claude/permissions/ruleset"
import { extractCommand } from "@/lib/ai/agent/execution/permissions/command-from-tool"
import { summarizeToolCall } from "@/lib/chat/run-status"
import { bareToolName, editedPathsOfCall } from "@/lib/chat/tool-summary"
import { commandOf } from "@/lib/execution/verification/detect"
import {
  mayBeOutboundCall,
  normalizeToolId,
  SHELL_TOOL_IDS,
} from "@/lib/policy/risk/outbound-tools"

import { commandAllowedByVoice, namesSecret, staysInFolder } from "./spoken-approval-command"

/** Tools that read a page or search the web and change nothing. */
const WEB_READS: ReadonlySet<string> = new Set([
  "webfetch",
  "web_fetch",
  "websearch",
  "web_search",
  "web_research",
])

/** A patch that takes a file away. */
const DELETES_FILE = /^(\+\+\+ \/dev\/null|deleted file mode|\*\*\* Delete File)/m

/** Longer than this nobody can follow by ear, so it has to be read. */
export const SPOKEN_CONTENT_MAX = 160

export interface ApprovalContent {
  /** The tool, without the server it comes from. */
  tool: string
  /** The command, files or address it is about, whole. Empty when it names none. */
  detail: string
  /** The folder a command asks to run in, when it names one. */
  folder?: string
}

function commandLine({ toolName, input }: PermissionRequestEvent): string | null {
  const name = normalizeToolId(toolName)
  if (!SHELL_TOOL_IDS.has(name)) return null
  return extractCommand(name, input) ?? commandOf(input) ?? ""
}

function folderOf({ input }: PermissionRequestEvent): string | undefined {
  const named = [input.cwd, input.workdir].find((value) => typeof value === "string" && value)
  return named as string | undefined
}

/** What the person hears and sees of a request. */
export function approvalContent(request: PermissionRequestEvent): ApprovalContent {
  const { toolName, input } = request
  const command = commandLine(request)
  const folder = command === null ? undefined : folderOf(request)
  const web = WEB_READS.has(normalizeToolId(toolName))
    ? [input.url, input.query, input.question].find((value) => typeof value === "string")
    : undefined
  return {
    tool: bareToolName(toolName),
    detail:
      command ||
      editedPathsOfCall(toolName, input).join(", ") ||
      (web as string | undefined) ||
      summarizeToolCall(toolName, input),
    ...(folder ? { folder } : {}),
  }
}

export interface ApprovalFacts {
  /** The folder the work happens in. */
  cwd?: string
  /** The command check rated the command as low risk. */
  lowRiskCommand?: boolean
}

/**
 * The command a rating is needed for, and the folder it runs in. Null when no
 * rating could change the answer.
 */
export function commandToRate(
  request: PermissionRequestEvent,
  cwd: string | undefined
): { command: string; cwd: string } | null {
  const command = commandLine(request)
  return cwd && command && spokenAnswerAllowed(request, { cwd, lowRiskCommand: true })
    ? { command, cwd: folderOf(request) ?? cwd }
    : null
}

/** Whether a spoken yes is enough. */
export function spokenAnswerAllowed(
  request: PermissionRequestEvent,
  { cwd, lowRiskCommand }: ApprovalFacts
): boolean {
  const { toolName, input, permissionClass } = request
  if (
    request.requiresHumanApproval ||
    request.requiresPerCallApproval ||
    request.blockedPath ||
    request.outbound ||
    (permissionClass && permissionClass !== "workspace") ||
    mayBeOutboundCall(toolName, input)
  ) {
    return false
  }
  const { detail, folder } = approvalContent(request)
  if (!detail || detail.length > SPOKEN_CONTENT_MAX) return false
  if (WEB_READS.has(normalizeToolId(toolName))) {
    return typeof input.url !== "string" || /^https?:/i.test(input.url)
  }
  // Without the folder nothing says what is inside it.
  if (cwd === undefined) return false
  if (commandLine(request) !== null) {
    return (
      lowRiskCommand === true &&
      // What it is given beside the command is not read out.
      !input.env &&
      !input.dangerouslyDisableSandbox &&
      (folder === undefined || staysInFolder(folder, cwd)) &&
      commandAllowedByVoice(detail, cwd)
    )
  }
  const paths = editedPathsOfCall(toolName, input)
  return (
    paths.length > 0 &&
    !DELETES_FILE.test(String(input.patch ?? "")) &&
    paths.every(
      (path) =>
        staysInFolder(path, cwd) &&
        !namesSecret(path) &&
        resolvePermission("Edit", path, [], { cwd }) === "allow"
    )
  )
}

/** The words alone, so that quotes, dots and hyphens do not matter. */
const spoken = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()

function timesNamed(name: string, text: string): number {
  const words = spoken(name)
  if (!words) return 0
  // A voice may join or part the words of a name. It may not leave one out.
  const whole = new RegExp(`(?:^|[^a-z0-9])${words.replaceAll(" ", " ?")}(?![a-z0-9])`, "gu")
  return spoken(text).match(whole)?.length ?? 0
}

/**
 * Whether the voice named the one thing the answer depends on. Unlike a path,
 * that is a short name, so all of it has to be heard, and as often as it stands
 * in what was to be read: the application or the task may be called the same.
 */
export function wasNamed(name: string, asked: string, said: string): boolean {
  return timesNamed(name, said) >= Math.max(1, timesNamed(name, asked))
}

/**
 * Whether the voice read out what is asked for, going by the provider's own
 * transcript. A voice says a path or a flag in its own way, so half of the words
 * count. One that only says that something is asked has none of them.
 */
export function wasReadOut(detail: string, said: string): boolean {
  const wordsOf = (text: string): string[] =>
    text.toLowerCase().match(/[a-z0-9]+|[^\x00-\x7f]+/g) ?? []
  const heard = wordsOf(said)
  const together = heard.join("")
  const words = wordsOf(detail).filter((word) => !/^[a-z]$/.test(word))
  const found = words.filter(
    (word) =>
      heard.includes(word) ||
      ((word.length > 3 || !/^[a-z0-9]/.test(word)) && together.includes(word))
  )
  return found.length > 0 && found.length * 2 >= words.length
}
