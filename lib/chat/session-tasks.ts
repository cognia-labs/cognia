/**
 * The session's current task list, derived from the transcript.
 *
 * The agent keeps its own task list with one of two tool families:
 *
 *   - `TodoWrite` — stateless; every call carries the full list.
 *   - `TaskCreate` / `TaskUpdate` / `TaskList` — incremental; `TaskCreate`
 *     returns a stable id, `TaskUpdate` patches (or deletes) one task by id,
 *     and `TaskList` returns the whole graph. Both the Claude Agent SDK and the
 *     sidecar's core tools (`sidecar/src/tools/builtin/core-files/tasks.ts`)
 *     emit these.
 *
 * Both are folded here, in transcript order, into one list of
 * {@link TaskViewItem}s. The family called last wins; the two are never
 * merged, because their ids cannot be matched up. The list is session-level:
 * a later turn that writes no tasks does not clear it.
 *
 * Only a call that ran and was not refused counts. A call still running,
 * waiting for approval, denied or failed changed nothing; the one exception is
 * a running `TaskCreate`, which shows its row while the id is on its way.
 *
 * Every task tool call also gets a before/after snapshot, so the transcript
 * can render one line saying what that call changed instead of redrawing the
 * whole list each time. Snapshots are built when they are read: copying the
 * list at every call grows with the square of its length.
 *
 * Pure. Per-message extraction is memoized on the message object: a streamed
 * frame replaces only the message being written, so a long history is not
 * re-walked on every frame.
 */

import type { UIMessage } from "ai"

import { parseTodoInput } from "@/lib/chat/todos"
import type { TaskViewItem, TaskViewStatus } from "@/lib/tasks/task-view"

export type TaskToolKind = "todo_write" | "task_create" | "task_update" | "task_list"

const TASK_TOOL_NAMES: Record<string, TaskToolKind> = {
  TodoWrite: "todo_write",
  TaskCreate: "task_create",
  TaskUpdate: "task_update",
  TaskList: "task_list",
}

/**
 * Namespaces the host registers its own task tools under. A third-party MCP
 * server's `TodoWrite` is someone else's tool and stays a generic tool card.
 */
const HOST_TOOL_PREFIXES = ["mcp__cognia-tools__", "mcp__cognia-plugin-tools__"]

function bareToolName(part: { type?: unknown; toolName?: unknown }): string | null {
  const type = part.type
  if (typeof type !== "string") return null
  let name: string | null = null
  if (type === "dynamic-tool") name = typeof part.toolName === "string" ? part.toolName : null
  else if (type.startsWith("tool-")) name = type.slice("tool-".length)
  if (!name) return null
  for (const prefix of HOST_TOOL_PREFIXES) {
    if (name.startsWith(prefix)) return name.slice(prefix.length)
  }
  return name
}

/** The task tool a message part calls, or null for anything else. */
export function taskToolKind(part: unknown): TaskToolKind | null {
  if (!part || typeof part !== "object") return null
  const name = bareToolName(part as { type?: unknown; toolName?: unknown })
  return name ? (TASK_TOOL_NAMES[name] ?? null) : null
}

export type TaskFamily = "todo" | "tasks"

interface TaskToolEvent {
  kind: TaskToolKind
  toolCallId: string
  messageId: string
  input: unknown
  output: unknown
  /** `done` ran and applied, `open` has no result yet, `refused` changed nothing. */
  outcome: "done" | "open" | "refused"
}

/** The Agent SDK answers a refused `TaskUpdate` in prose, without an error flag. */
const UPDATE_REFUSED = /^\s*(?:task\b.*\bnot found|interrupted\b.*\bnot changed)/i

function callOutcome(
  kind: TaskToolKind,
  state: unknown,
  output: unknown
): TaskToolEvent["outcome"] {
  if (state === "output-error" || state === "output-denied") return "refused"
  if (state !== "output-available") return "open"
  if (kind !== "task_update") return "done"
  const text = outputText(output)
  const refused =
    parseJsonObject(text ?? output)?.success === false || UPDATE_REFUSED.test(text ?? "")
  return refused ? "refused" : "done"
}

/** Whether a task tool call ran into a refusal or failure and changed nothing. */
export function taskCallRefused(part: { state?: unknown; output?: unknown }): boolean {
  const kind = taskToolKind(part)
  return kind !== null && callOutcome(kind, part.state, part.output) === "refused"
}

/** What a refused task call was about and the host's reason, as far as it gave one. */
export interface TaskCallRefusal {
  /** The task's id, for an update. */
  taskId?: string
  /** The task's subject, where the call named one. */
  subject?: string
  reason?: string
}

/** Why a task tool call changed nothing, or null when it did or may still. */
export function taskCallRefusal(part: {
  state?: unknown
  input?: unknown
  output?: unknown
  errorText?: unknown
  approval?: { reason?: unknown }
}): TaskCallRefusal | null {
  if (!taskCallRefused(part)) return null
  const input = (part.input ?? {}) as Record<string, unknown>
  const id = typeof input.taskId === "number" ? String(input.taskId) : input.taskId
  const text = outputText(part.output)
  const json = parseJsonObject(text ?? part.output)
  const reason = [
    part.errorText,
    part.approval?.reason,
    json ? (json.error ?? json.message ?? json.reason) : text,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0)
  return {
    ...(typeof id === "string" && id ? { taskId: id } : {}),
    ...(typeof input.subject === "string" && input.subject.trim()
      ? { subject: input.subject.trim() }
      : {}),
    ...(reason ? { reason: reason.trim() } : {}),
  }
}

const eventCache = new WeakMap<UIMessage, TaskToolEvent[]>()

function extractEvents(message: UIMessage): TaskToolEvent[] {
  const cached = eventCache.get(message)
  if (cached) return cached
  const events: TaskToolEvent[] = []
  if (message.role === "assistant") {
    message.parts?.forEach((part, index) => {
      const kind = taskToolKind(part)
      if (!kind) return
      const p = part as {
        toolCallId?: unknown
        input?: unknown
        output?: unknown
        state?: unknown
      }
      events.push({
        kind,
        toolCallId:
          typeof p.toolCallId === "string" && p.toolCallId
            ? p.toolCallId
            : `${message.id}:${index}`,
        messageId: message.id,
        input: p.input,
        output: p.output,
        outcome: callOutcome(kind, p.state, p.output),
      })
    })
  }
  eventCache.set(message, events)
  return events
}

// ── output parsing (SDK text and sidecar JSON) ─────────────────────────────

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text.startsWith("{")) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Tool output as text: plain strings, or MCP-style `[{type:"text",text}]` content. */
function outputText(value: unknown): string | null {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    const texts = value
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : ""
      )
      .filter(Boolean)
    return texts.length > 0 ? texts.join("\n") : null
  }
  return null
}

/** The id `TaskCreate` assigned: `{task:{id}}` JSON, or SDK text "Task #3 created …". */
export function parseCreatedTaskId(output: unknown): string | null {
  const text = outputText(output)
  const json = parseJsonObject(text ?? output)
  const task = json?.task
  if (task && typeof task === "object") {
    const id = (task as { id?: unknown }).id
    if (typeof id === "string" && id) return id
    if (typeof id === "number") return String(id)
  }
  if (text) {
    const match = /#([\w-]+)/.exec(text) ?? /\btask\s+([\w-]+)\s+created/i.exec(text)
    if (match?.[1]) return match[1]
  }
  return null
}

function taskStatusFrom(value: unknown): TaskViewStatus | null {
  if (value === "pending" || value === "in_progress" || value === "completed") return value
  return null
}

interface ListedTask {
  id: string
  subject: string
  status: TaskViewStatus
  owner?: string
  blockedBy?: string[]
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((id): id is string | number => typeof id === "string" || typeof id === "number")
    .map(String)
}

function listedTask(raw: unknown): ListedTask | null {
  if (!raw || typeof raw !== "object") return null
  const t = raw as Record<string, unknown>
  const id = typeof t.id === "number" ? String(t.id) : t.id
  if (typeof id !== "string" || typeof t.subject !== "string") return null
  const blockedBy = idList(t.blockedBy)
  return {
    id,
    subject: t.subject,
    status: taskStatusFrom(t.status) ?? "pending",
    ...(typeof t.owner === "string" && t.owner ? { owner: t.owner } : {}),
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
  }
}

/**
 * A `TaskList` result: `{tasks:[…]}` JSON, or SDK lines like
 * "#2 [pending] Subject (owner) [blocked by #1]". The owner stays in the
 * subject here: "Subject (part 2)" reads the same.
 */
export function parseTaskListOutput(output: unknown): ListedTask[] | null {
  const text = outputText(output)
  const json = parseJsonObject(text ?? output)
  if (json && Array.isArray(json.tasks)) {
    return json.tasks.map(listedTask).filter((task) => task !== null)
  }
  if (!text) return null
  const out: ListedTask[] = []
  for (const line of text.split("\n")) {
    const match = /^\s*#?([\w-]+)\.?\s*\[(pending|in_progress|completed)\]\s*(.+?)\s*$/.exec(line)
    if (!match) continue
    const blocked = /\s*\[blocked by ([^\]]+)\]$/.exec(match[3]!)
    const blockedBy = blocked?.[1]!.split(/[\s,#]+/).filter(Boolean) ?? []
    out.push({
      id: match[1]!,
      status: match[2] as TaskViewStatus,
      subject: blocked ? match[3]!.slice(0, blocked.index) : match[3]!,
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    })
  }
  return out.length > 0 ? out : /no tasks/i.test(text) ? [] : null
}

// ── fold ────────────────────────────────────────────────────────────────────

export interface TaskSnapshotChange {
  before: readonly TaskViewItem[]
  after: readonly TaskViewItem[]
  family: TaskFamily
}

export interface SessionTaskList {
  family: TaskFamily
  items: readonly TaskViewItem[]
  /** The task tool call that last changed the list. */
  lastToolCallId: string
  lastMessageId: string
}

export interface SessionTaskTimeline {
  current: SessionTaskList | null
  /** Before/after of the family's list around each task tool call. */
  byToolCallId: ReadonlyMap<string, TaskSnapshotChange>
}

const EMPTY: readonly TaskViewItem[] = []

/** One change to the incremental list. Insertion order is the creation order. */
type TaskStep =
  | { kind: "set"; items: readonly TaskViewItem[] }
  | { kind: "remove"; id: string }
  | { kind: "replace"; items: readonly TaskViewItem[] }

function applyStep(list: Map<string, TaskViewItem>, step: TaskStep): void {
  if (step.kind === "remove") {
    list.delete(step.id)
    for (const item of list.values()) {
      if (item.blockedBy?.includes(step.id)) {
        list.set(
          item.id,
          withBlockers(
            item,
            item.blockedBy.filter((id) => id !== step.id)
          )
        )
      }
    }
    return
  }
  if (step.kind === "replace") list.clear()
  for (const item of step.items) list.set(item.id, item)
}

/** The list as it stood after its first `count` steps, replayed when asked for. */
function stepSnapshots(steps: readonly TaskStep[]): (count: number) => readonly TaskViewItem[] {
  const cache = new Map<number, readonly TaskViewItem[]>()
  return (count) => {
    const cached = cache.get(count)
    if (cached) return cached
    const list = new Map<string, TaskViewItem>()
    let from = count
    while (from > 0 && steps[from - 1]!.kind !== "replace") from -= 1
    for (let i = Math.max(0, from - 1); i < count; i++) applyStep(list, steps[i]!)
    const snapshot = [...list.values()]
    cache.set(count, snapshot)
    return snapshot
  }
}

function withBlockers(item: TaskViewItem, blockedBy: readonly string[]): TaskViewItem {
  const { blockedBy: _replaced, ...rest } = item
  return blockedBy.length > 0 ? { ...rest, blockedBy } : rest
}

function fromListed(task: ListedTask, prior: TaskViewItem | undefined): TaskViewItem {
  let title = task.subject
  let owner = task.owner
  // An SDK line reads "Subject (owner)". Only a title already known tells the
  // owner from a subject that ends in brackets itself.
  if (!owner && prior && title.startsWith(`${prior.title} (`) && title.endsWith(")")) {
    owner = title.slice(prior.title.length + 2, -1)
    title = prior.title
  }
  return {
    id: task.id,
    title,
    status: task.status,
    ...(prior?.activeForm ? { activeForm: prior.activeForm } : {}),
    ...(owner ? { owner } : {}),
    ...(task.blockedBy ? { blockedBy: task.blockedBy } : {}),
  }
}

/** The rows one `TaskUpdate` leaves behind: the task, and the tasks it now blocks. */
function updatedItems(
  list: ReadonlyMap<string, TaskViewItem>,
  id: string,
  input: Record<string, unknown>,
  output: unknown
): TaskViewItem[] {
  const subject = typeof input.subject === "string" ? input.subject.trim() : ""
  const status = taskStatusFrom(input.status)
  // A task created before the loaded history: keep it visible by id.
  const base: TaskViewItem = list.get(id) ?? { id, title: subject || `#${id}`, status: "pending" }
  let next: TaskViewItem = {
    ...base,
    ...(subject ? { title: subject } : {}),
    ...(status ? { status } : {}),
  }
  if (input.activeForm === null) delete next.activeForm
  else if (typeof input.activeForm === "string") next.activeForm = input.activeForm
  if (input.owner === null) delete next.owner
  else if (typeof input.owner === "string" && input.owner) next.owner = input.owner

  // The sidecar answers with the whole task; the SDK only names it.
  const text = outputText(output)
  const result = listedTask(parseJsonObject(text ?? output)?.task)
  // The SDK applies the rest of an update whose dependency it could not add.
  const linked = !/no dependency added/i.test(text ?? "")
  const edges = (key: string) => (linked ? idList(input[key]).filter((other) => other !== id) : [])
  if (result?.id === id) {
    next = fromListed(result, next)
  } else {
    const removed = new Set(idList(input.removeBlockedBy))
    next = withBlockers(next, [
      ...new Set([
        ...(next.blockedBy ?? []).filter((other) => !removed.has(other)),
        ...edges("addBlockedBy"),
      ]),
    ])
  }

  const items = [next]
  const blocks = new Set(edges("addBlocks"))
  for (const other of new Set([...blocks, ...idList(input.removeBlocks)])) {
    const item = list.get(other)
    if (!item || other === id) continue
    const rest = (item.blockedBy ?? []).filter((blocker) => blocker !== id)
    items.push(withBlockers(item, blocks.has(other) ? [...rest, id] : rest))
  }
  return items
}

/** Fold every task tool call of the transcript, oldest first. */
export function deriveSessionTasks(messages: readonly UIMessage[]): SessionTaskTimeline {
  let todoItems: readonly TaskViewItem[] = EMPTY
  const taskItems = new Map<string, TaskViewItem>()
  const steps: TaskStep[] = []
  const snapshot = stepSnapshots(steps)
  let family: TaskFamily | null = null
  let last: { toolCallId: string; messageId: string } | null = null
  const byToolCallId = new Map<string, TaskSnapshotChange>()

  for (const message of messages) {
    for (const event of extractEvents(message)) {
      const creating = event.kind === "task_create" && event.outcome === "open"
      if (event.outcome !== "done" && !creating) continue
      if (event.kind === "todo_write") {
        const parsed = parseTodoInput(event.input)
        if (!parsed) continue
        const before = todoItems
        todoItems = parsed.map((todo, i) => ({
          id: `todo-${i}`,
          title: todo.content,
          status: todo.status,
          ...(todo.activeForm ? { activeForm: todo.activeForm } : {}),
        }))
        family = "todo"
        last = { toolCallId: event.toolCallId, messageId: event.messageId }
        byToolCallId.set(event.toolCallId, { before, after: todoItems, family: "todo" })
        continue
      }

      const input = (event.input ?? {}) as Record<string, unknown>
      let step: TaskStep
      if (event.kind === "task_create") {
        const subject = typeof input.subject === "string" ? input.subject.trim() : ""
        if (!subject) continue
        // In flight: no id yet. A provisional key keeps the row on screen; the
        // next derivation (output arrived) replaces it with the real id.
        const id = parseCreatedTaskId(event.output) ?? `pending:${event.toolCallId}`
        const activeForm = typeof input.activeForm === "string" ? input.activeForm : undefined
        const items = [
          {
            id,
            title: subject,
            status: "pending" as const,
            ...(activeForm ? { activeForm } : {}),
          },
        ]
        // An id handed out twice comes from a task store that started over: the
        // agent no longer has the earlier list, so this call begins a new one.
        step = taskItems.has(id) ? { kind: "replace", items } : { kind: "set", items }
      } else if (event.kind === "task_update") {
        const id =
          typeof input.taskId === "string"
            ? input.taskId
            : typeof input.taskId === "number"
              ? String(input.taskId)
              : null
        if (!id) continue
        if (input.status === "deleted") {
          if (!taskItems.has(id)) continue
          step = { kind: "remove", id }
        } else {
          step = { kind: "set", items: updatedItems(taskItems, id, input, event.output) }
        }
      } else {
        const listed = parseTaskListOutput(event.output)
        if (!listed) continue
        step = {
          kind: "replace",
          items: listed.map((task) => fromListed(task, taskItems.get(task.id))),
        }
      }
      const restarted = event.kind === "task_create" && step.kind === "replace"
      const before = steps.length
      steps.push(step)
      applyStep(taskItems, step)
      family = "tasks"
      last = { toolCallId: event.toolCallId, messageId: event.messageId }
      byToolCallId.set(event.toolCallId, {
        get before() {
          return restarted ? EMPTY : snapshot(before)
        },
        get after() {
          return snapshot(before + 1)
        },
        family: "tasks",
      })
    }
  }

  const items = family === "todo" ? todoItems : family === "tasks" ? [...taskItems.values()] : EMPTY
  return {
    current:
      family && last && items.length > 0
        ? { family, items, lastToolCallId: last.toolCallId, lastMessageId: last.messageId }
        : null,
    byToolCallId,
  }
}

// ── diff ────────────────────────────────────────────────────────────────────

export interface TaskListDiff {
  completed: TaskViewItem[]
  started: TaskViewItem[]
  added: TaskViewItem[]
  removed: TaskViewItem[]
  /** The list after the change. */
  done: number
  total: number
}

/**
 * What changed between two snapshots. Items are matched by id for the
 * incremental family and by title for `TodoWrite` (its ids are positional,
 * and a rewritten list reorders freely). Items sharing a title pair up one to
 * one.
 */
export function diffTaskSnapshots(
  before: readonly TaskViewItem[],
  after: readonly TaskViewItem[],
  family: TaskFamily
): TaskListDiff {
  const key = (item: TaskViewItem) => (family === "todo" ? item.title : item.id)
  const unmatched = new Map<string, TaskViewItem[]>()
  for (const item of before) {
    const same = unmatched.get(key(item))
    if (same) same.push(item)
    else unmatched.set(key(item), [item])
  }
  const take = (item: TaskViewItem, sameStatus: boolean): TaskViewItem | undefined => {
    const same = unmatched.get(key(item)) ?? []
    const index = sameStatus ? same.findIndex((old) => old.status === item.status) : 0
    return index < 0 ? undefined : same.splice(index, 1)[0]
  }
  // What was already done or running stays so. Then the finished ones claim an
  // earlier item before the pending ones do, which are what a list grows by.
  const settled = new Set(after.filter((item) => item.status !== "pending" && take(item, true)))
  const rank = (item: TaskViewItem) =>
    item.status === "completed" ? 0 : item.status === "in_progress" ? 1 : 2
  const known = new Set(
    after
      .filter((item) => !settled.has(item))
      .sort((a, b) => rank(a) - rank(b))
      .filter((item) => take(item, true) ?? take(item, false))
  )
  const changed = after.filter((item) => !settled.has(item))
  const completed = changed.filter((item) => known.has(item) && item.status === "completed")
  const started = changed.filter((item) => known.has(item) && item.status === "in_progress")
  const added = changed.filter((item) => !known.has(item))
  const removed = new Set([...unmatched.values()].flat())
  return {
    completed,
    started,
    added,
    removed: before.filter((item) => removed.has(item)),
    done: after.filter((item) => item.status === "completed").length,
    total: after.length,
  }
}
