/**
 * Turn a file into rows the tracker can create (spec 2026-09-06, Import).
 *
 * Three formats, one output shape:
 *   csv       a header row, then one issue per record. Column names are
 *             matched case-insensitively against a small vocabulary (title,
 *             description, status, priority, assignee, labels, due, estimate,
 *             parent, id), with common aliases.
 *   json      the tracker's own export (`{ issues: [...] }`) or a bare array
 *             of objects with the same keys as the CSV columns.
 *   markdown  task lists. `- [ ] title` and `- [x] title` are issues,
 *             `#` headings are parents of the items under them, indentation
 *             nests one item under the previous less-indented one.
 *
 * Every row gets a stable `externalId`: the source's own id when it names one,
 * else a hash of what it says and which occurrence of that it is. Importing the
 * same file twice creates nothing the second time (`import:<format>` refs), and
 * no two rows of one file share an id.
 * The parser never touches Dexie. `apply.ts` does.
 */

import { parseCsv } from "@/lib/ai/eval/import/parse-tabular"
import type { IssuePriority, IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import { ISSUE_PRIORITIES, ISSUE_STATUSES } from "@cognia/plugin-contract/types/issues/index"

export const ISSUE_IMPORT_FORMATS = ["csv", "json", "markdown"] as const
export type IssueImportFormat = (typeof ISSUE_IMPORT_FORMATS)[number]

export interface ImportedIssue {
  /** Stable across imports of the same source, and unique within one file. */
  externalId: string
  title: string
  description?: string
  status?: IssueStatus
  priority?: IssuePriority
  assigneeLabel?: string
  /** The agent or team an exported issue was given to. Its id is this tracker's own. */
  executor?: { kind: "agent" | "team"; id: string; label?: string }
  labels: string[]
  dueDate?: number
  estimate?: number
  /**
   * `externalId` of the parent: a row of this file, or one a former import may
   * have created.
   */
  parentExternalId?: string
  /** The source's own id or identifier, kept as the ref's label. */
  sourceId?: string
}

export interface IssueImportParse {
  format: IssueImportFormat
  rows: ImportedIssue[]
  /** Rows not taken, with their index in the file. */
  skipped: Array<{ index: number; reason: "no-title" | "duplicate-id" }>
  /**
   * Rows whose parents lead back to themselves. No order of them is the right
   * one, so each is taken without a parent.
   */
  loops: Array<{ index: number; title: string }>
}

/** FNV-1a over the row's identity, as 8 hex chars. Deterministic, fast, enough. */
export function stableRowId(parts: readonly (string | undefined)[]): string {
  const text = parts.map((part) => (part ?? "").trim().toLowerCase()).join(" ")
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

const COLUMN_ALIASES: Record<keyof Omit<ImportedIssue, "externalId" | "executor">, string[]> = {
  title: ["title", "summary", "name", "subject", "issue"],
  description: ["description", "body", "details", "notes"],
  status: ["status", "state", "column"],
  priority: ["priority", "prio"],
  assigneeLabel: ["assignee", "owner", "assigned to", "assigned_to"],
  labels: ["labels", "tags", "label", "tag"],
  dueDate: ["due", "due date", "due_date", "duedate", "deadline"],
  estimate: ["estimate", "points", "story points", "story_points", "effort"],
  parentExternalId: ["parent", "parent id", "parent_id", "epic"],
  sourceId: ["id", "key", "identifier", "issue id", "issue_id", "number"],
}

function normalizeHeader(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
}

/** Map a header row to the fields it carries. Unknown columns are ignored. */
export function resolveColumns(headers: readonly string[]): Map<keyof ImportedIssue, string> {
  const out = new Map<keyof ImportedIssue, string>()
  for (const header of headers) {
    const key = normalizeHeader(header)
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES) as Array<
      [keyof ImportedIssue, string[]]
    >) {
      if (out.has(field)) continue
      if (aliases.some((alias) => normalizeHeader(alias) === key)) {
        out.set(field, header)
        break
      }
    }
  }
  return out
}

export function parseStatus(value: unknown): IssueStatus | undefined {
  if (typeof value !== "string") return undefined
  const key = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
  if ((ISSUE_STATUSES as readonly string[]).includes(key)) return key as IssueStatus
  const aliases: Record<string, IssueStatus> = {
    open: "todo",
    new: "backlog",
    doing: "in_progress",
    wip: "in_progress",
    started: "in_progress",
    review: "in_review",
    reviewing: "in_review",
    closed: "done",
    complete: "done",
    completed: "done",
    resolved: "done",
    cancelled: "canceled",
    wontfix: "canceled",
    "won't_fix": "canceled",
  }
  return aliases[key]
}

export function parsePriority(value: unknown): IssuePriority | undefined {
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase()
  if ((ISSUE_PRIORITIES as readonly string[]).includes(key)) return key as IssuePriority
  const aliases: Record<string, IssuePriority> = {
    p0: "urgent",
    critical: "urgent",
    highest: "urgent",
    p1: "high",
    p2: "medium",
    normal: "medium",
    p3: "low",
    lowest: "low",
    p4: "low",
  }
  return aliases[key]
}

export function parseDate(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "string" || !value.trim()) return undefined
  const text = value.trim()
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text)
  if (ymd) return new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 12).getTime()
  const parsed = Date.parse(text)
  return Number.isNaN(parsed) ? undefined : parsed
}

export function parseNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value !== "string" || !value.trim()) return undefined
  const parsed = Number(value.trim())
  return Number.isFinite(parsed) ? parsed : undefined
}

export function parseLabels(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean)
  }
  if (typeof value !== "string") return []
  return value
    .split(/[,;|]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = String(value).trim()
  return text ? text : undefined
}

/** The id of a row its source names. Its title and place may change between exports. */
function sourceRowId(sourceId: string): string {
  return `id:${sourceId.trim().toLowerCase()}`
}

/** Ids for the rows a source does not name: what they say, then which one of those. */
function rowIdentity(format: IssueImportFormat) {
  const seen = new Map<string, number>()
  return (parts: readonly (string | undefined)[]): string => {
    const id = stableRowId([format, ...parts])
    const occurrence = (seen.get(id) ?? 0) + 1
    seen.set(id, occurrence)
    return occurrence === 1 ? id : `${id}#${occurrence}`
  }
}

/** One generic object (a CSV record or a JSON element) to a row. */
function rowFromObject(
  raw: Record<string, unknown>,
  columns: Map<keyof ImportedIssue, string>,
  identify: ReturnType<typeof rowIdentity>
): ImportedIssue | null {
  const read = (field: keyof ImportedIssue): unknown => {
    const column = columns.get(field)
    return column === undefined ? undefined : raw[column]
  }
  const title = textOf(read("title"))
  if (!title) return null
  const sourceId = textOf(read("sourceId"))
  const description = textOf(read("description"))
  const parent = textOf(read("parentExternalId"))
  const row: ImportedIssue = {
    externalId: sourceId ? sourceRowId(sourceId) : identify([title, description]),
    title,
    labels: parseLabels(read("labels")),
    ...(description ? { description } : {}),
    ...(sourceId ? { sourceId } : {}),
  }
  const status = parseStatus(read("status"))
  if (status) row.status = status
  const priority = parsePriority(read("priority"))
  if (priority) row.priority = priority
  const assignee = textOf(read("assigneeLabel"))
  if (assignee) row.assigneeLabel = assignee
  const due = parseDate(read("dueDate"))
  if (due !== undefined) row.dueDate = due
  const estimate = parseNumber(read("estimate"))
  if (estimate !== undefined) row.estimate = estimate
  if (parent) row.parentExternalId = parent
  return row
}

interface ParsedRecord {
  index: number
  row: ImportedIssue
  /** Every name the file may call this row by when it is a parent. */
  names: string[]
}

/**
 * After every row is known, point each `parentExternalId` at the row it names.
 * A name no row carries stays as the id a former import would have given it;
 * `apply.ts` looks there. Links that close a loop are dropped and reported.
 */
function finishRecords(
  format: IssueImportFormat,
  records: readonly ParsedRecord[],
  skipped: IssueImportParse["skipped"]
): IssueImportParse {
  const taken: ParsedRecord[] = []
  const ids = new Set<string>()
  for (const record of records) {
    if (ids.has(record.row.externalId)) {
      skipped.push({ index: record.index, reason: "duplicate-id" })
      continue
    }
    ids.add(record.row.externalId)
    taken.push(record)
  }
  skipped.sort((a, b) => a.index - b.index)

  const byName = new Map<string, string>()
  for (const { row, names } of taken) {
    for (const name of names) {
      const key = name.toLowerCase()
      if (!byName.has(key)) byName.set(key, row.externalId)
    }
  }
  const parentOf = new Map<string, string>()
  for (const { row } of taken) {
    if (!row.parentExternalId) continue
    row.parentExternalId =
      byName.get(row.parentExternalId.toLowerCase()) ?? sourceRowId(row.parentExternalId)
    parentOf.set(row.externalId, row.parentExternalId)
  }

  const looped = loopMembers(parentOf)
  const loops: IssueImportParse["loops"] = []
  for (const { index, row } of taken) {
    if (!looped.has(row.externalId)) continue
    delete row.parentExternalId
    loops.push({ index, title: row.title })
  }
  return { format, rows: taken.map(({ row }) => row), skipped, loops }
}

/** The ids lying on a parent loop. A row merely under one is not on it. */
function loopMembers(parentOf: ReadonlyMap<string, string>): Set<string> {
  const looped = new Set<string>()
  const settled = new Set<string>()
  for (const start of parentOf.keys()) {
    const path: string[] = []
    const onPath = new Map<string, number>()
    let cursor: string | undefined = start
    while (cursor !== undefined && !settled.has(cursor) && !onPath.has(cursor)) {
      onPath.set(cursor, path.length)
      path.push(cursor)
      cursor = parentOf.get(cursor)
    }
    const entry = cursor === undefined ? undefined : onPath.get(cursor)
    if (entry !== undefined) for (const id of path.slice(entry)) looped.add(id)
    for (const id of path) settled.add(id)
  }
  return looped
}

export function parseCsvIssues(text: string): IssueImportParse {
  const parsed = parseCsv(text)
  const columns = resolveColumns(parsed.columns)
  const identify = rowIdentity("csv")
  const records: ParsedRecord[] = []
  const skipped: IssueImportParse["skipped"] = []
  parsed.rows.forEach((raw, index) => {
    const row = rowFromObject(raw, columns, identify)
    if (row) records.push({ index, row, names: row.sourceId ? [row.sourceId] : [] })
    else skipped.push({ index, reason: "no-title" })
  })
  return finishRecords("csv", records, skipped)
}

export function parseJsonIssues(text: string): IssueImportParse {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error("Not valid JSON")
  }
  const list: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { issues?: unknown }).issues)
      ? ((data as { issues: unknown[] }).issues as unknown[])
      : []
  const identify = rowIdentity("json")
  const records: ParsedRecord[] = []
  const skipped: IssueImportParse["skipped"] = []
  list.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") {
      skipped.push({ index, reason: "no-title" })
      return
    }
    const raw = entry as Record<string, unknown>
    // The tracker's own rows store `assignee` as an actor and `parentId` as an
    // id. Flatten both onto the column vocabulary.
    const flat: Record<string, unknown> = { ...raw }
    let executor: ImportedIssue["executor"]
    if (raw.assignee && typeof raw.assignee === "object") {
      const { kind, id, label } = raw.assignee as { kind?: unknown; id?: unknown; label?: unknown }
      const name = textOf(label)
      if (kind === "agent" || kind === "team") {
        delete flat.assignee
        // Never a person of the same name: the work would look claimed.
        executor = { kind, id: textOf(id) ?? "", ...(name ? { label: name } : {}) }
      } else flat.assignee = name
    }
    if (typeof raw.parentId === "string") flat.parent = raw.parentId
    // A row can be named by its printed identifier or by its stored id.
    const names = [raw.identifier, raw.id].map(textOf).filter((name) => name !== undefined)
    if (names[0]) flat.id = names[0]
    if (Array.isArray(raw.labelNames)) flat.labels = raw.labelNames
    const row = rowFromObject(flat, resolveColumns(Object.keys(flat)), identify)
    if (!row) {
      skipped.push({ index, reason: "no-title" })
      return
    }
    if (executor) row.executor = executor
    if (row.sourceId) names.push(row.sourceId)
    records.push({ index, row, names })
  })
  return finishRecords("json", records, skipped)
}

const TASK_LINE = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.+?)\s*$/
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const BULLET_LINE = /^(\s*)[-*+]\s+(?!\[)(.+?)\s*$/

/**
 * Task lists. Headings become parents. A task nested (by indentation) under
 * another task becomes its child. Plain bullets under a task are its
 * description lines.
 */
export function parseMarkdownIssues(text: string): IssueImportParse {
  const rows: ImportedIssue[] = []
  const identify = rowIdentity("markdown")
  let heading: ImportedIssue | null = null
  const stack: Array<{ indent: number; row: ImportedIssue }> = []
  let last: ImportedIssue | null = null

  text.split(/\r?\n/).forEach((line) => {
    const headingMatch = HEADING_LINE.exec(line)
    if (headingMatch) {
      const title = headingMatch[2].trim()
      heading = {
        externalId: identify(["heading", title]),
        title,
        labels: [],
      }
      rows.push(heading)
      stack.length = 0
      last = heading
      return
    }
    const task = TASK_LINE.exec(line)
    if (task) {
      const indent = task[1].replace(/\t/g, "  ").length
      const title = task[3].trim()
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
      const parent = stack[stack.length - 1]?.row ?? heading
      const row: ImportedIssue = {
        externalId: identify([parent?.externalId, title]),
        title,
        labels: [],
        ...(task[2] !== " " ? { status: "done" as const } : {}),
        ...(parent ? { parentExternalId: parent.externalId } : {}),
      }
      rows.push(row)
      stack.push({ indent, row })
      last = row
      return
    }
    const bullet = BULLET_LINE.exec(line)
    if (bullet && last && last !== heading) {
      last.description = last.description ? `${last.description}\n${bullet[2]}` : bullet[2]
      return
    }
    if (line.trim() && last && last !== heading && !TASK_LINE.test(line)) {
      // Indented continuation text under a task.
      if (/^\s+\S/.test(line)) {
        last.description = last.description ? `${last.description}\n${line.trim()}` : line.trim()
      }
    }
  })
  return { format: "markdown", rows, skipped: [], loops: [] }
}

/** Guess the format from the file name, then from the content. */
export function detectIssueImportFormat(text: string, fileName?: string): IssueImportFormat {
  const ext = fileName?.toLowerCase().split(".").pop()
  if (ext === "csv") return "csv"
  if (ext === "json") return "json"
  if (ext === "md" || ext === "markdown") return "markdown"
  const trimmed = text.trim()
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return "json"
  if (/^\s*[-*+]\s+\[( |x|X)\]/m.test(trimmed) || /^#{1,6}\s/m.test(trimmed)) return "markdown"
  return "csv"
}

export function parseIssueImport(format: IssueImportFormat, text: string): IssueImportParse {
  switch (format) {
    case "csv":
      return parseCsvIssues(text)
    case "json":
      return parseJsonIssues(text)
    case "markdown":
      return parseMarkdownIssues(text)
  }
}
