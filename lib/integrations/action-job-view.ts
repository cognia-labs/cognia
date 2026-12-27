/**
 * What a person needs to know about an action job before answering it. Read
 * from the job itself: `input` is what the runner hands the action.
 */

import { githubActionTargets, isGithubIntegration } from "@/lib/policy/action-review/github-targets"
import type {
  IntegrationActionDef,
  IntegrationActionJob,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { readJsonPointer } from "./event-targets"

/** Where the write goes, written the way the service writes it. */
export function actionJobTargets(
  definition: Pick<PluginIntegrationDef, "id" | "actions"> | undefined,
  job: Pick<IntegrationActionJob, "actionId" | "input">,
  host?: string
): string[] {
  const action = definition?.actions.find((entry) => entry.id === job.actionId)
  if (!definition || !action) return []
  if (isGithubIntegration(definition)) {
    const comment = threadOf(job.input.commentId)
    return githubActionTargets(action, job.input, { host }).flatMap((target) => {
      if (target.kind !== "repository") return []
      const repository = target.recipient.replace(/^github:/, "")
      const named = repository.split("/").length > 2 ? repository : `github.com/${repository}`
      const thread = target.thread ? `${named}#${target.thread}` : named
      return [comment ? `${thread} (${comment})` : thread]
    })
  }
  return (action.scopeSelectors ?? []).flatMap((selector) => {
    const value = readJsonPointer(job.input, selector.jsonPointer)
    return typeof value === "string" || typeof value === "number" ? [String(value)] : []
  })
}

function threadOf(value: unknown): string | undefined {
  return typeof value === "number" || typeof value === "string" ? String(value) : undefined
}

export interface ActionJobField {
  key: string
  /** First lines of the value, cut to fit a row. */
  text: string
}

const SUMMARY_LINES = 3
const SUMMARY_CHARS = 280
/** Names the target, or only matters to the machine that runs the job. */
const UNSHOWN_KEYS = new Set([
  "repoFullName",
  "issueNumber",
  "prNumber",
  "commentId",
  "marker",
  "since",
  "kind",
])
/** What a reader looks for first. */
const LEADING_KEYS = ["title", "body", "comments"]

function textOf(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value === null) return "null"
  if (Array.isArray(value)) {
    if (!value.length) return "[]"
    return value
      .map((entry) => textOf(entry) ?? "")
      .join(value.some((entry) => entry && typeof entry === "object") ? "\n" : ", ")
  }
  if (typeof value === "object") {
    const { path, line, body } = value as Record<string, unknown>
    if (typeof body === "string")
      return `${[path, line].filter((part) => part !== undefined).join(":")} ${body}`.trim()
    return JSON.stringify(value)
  }
  return undefined
}

function firstLines(text: string): string {
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  const shown = lines.slice(0, SUMMARY_LINES).join("\n")
  const cut = [...shown].slice(0, SUMMARY_CHARS).join("")
  return cut.length < shown.length || lines.length > SUMMARY_LINES ? `${cut.trimEnd()}…` : cut
}

/** What the write says or changes, field by field. */
export function actionJobFields(
  action: Pick<IntegrationActionDef, "scopeSelectors"> | undefined,
  job: Pick<IntegrationActionJob, "input">
): ActionJobField[] {
  const targets = new Set(
    (action?.scopeSelectors ?? []).map((selector) => selector.jsonPointer.replace(/^\//, ""))
  )
  const rank = (key: string) => {
    const index = LEADING_KEYS.indexOf(key)
    return index === -1 ? LEADING_KEYS.length : index
  }
  return Object.entries(job.input)
    .filter(([key]) => !UNSHOWN_KEYS.has(key) && !targets.has(key))
    .sort(([a], [b]) => rank(a) - rank(b))
    .flatMap(([key, value]) => {
      const text = textOf(value)
      return text === undefined ? [] : [{ key, text: firstLines(text) }]
    })
}

export type ActionJobOriginKind =
  "manual" | "workflow" | "inbox" | "chat" | "bot" | "plugin" | "team"

export interface ActionJobOrigin {
  kind: ActionJobOriginKind
  /** The chat, workflow, Bot installation, plugin or team that asked. */
  id?: string
}

const OWNER_KINDS: Record<string, ActionJobOriginKind> = {
  "tool-call": "chat",
  workflow: "workflow",
  bot: "bot",
  plugin: "plugin",
  "agent-team": "team",
}

export function actionJobOrigin(
  job: Pick<IntegrationActionJob, "source" | "outbound" | "botBinding">
): ActionJobOrigin {
  const [prefix, ...rest] = (job.outbound?.ownerRef ?? "").split(":")
  const kind = OWNER_KINDS[prefix]
  if (kind) return { kind, id: rest.join(":") || undefined }
  return job.botBinding ? { kind: "bot", id: undefined } : { kind: job.source }
}

/** The name a person gave what asked, or undefined when it has none or is gone. */
export async function actionJobOriginName(origin: ActionJobOrigin): Promise<string | undefined> {
  if (!origin.id) return undefined
  const { getDb } = await import("@/lib/db/schema")
  switch (origin.kind) {
    case "chat":
      return (await import("@/lib/db/sessions")).getSession(origin.id).then((row) => row?.title)
    case "workflow":
      return (await getDb().workflows.get(origin.id))?.name
    case "team":
      return (await getDb().agentTeams.get(origin.id))?.name
    case "bot": {
      const installation = await getDb().botInstallations.get(origin.id)
      if (!installation) return undefined
      const { resolveInstalledBot } = await import("@/lib/bot/installed-bot")
      const bot = await resolveInstalledBot(installation)
      return bot?.definition.name ?? installation.definitionId
    }
    default:
      return origin.id
  }
}
