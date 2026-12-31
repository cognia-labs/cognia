// Session-scoped structured task graph behind the TaskCreate / TaskGet /
// TaskList / TaskUpdate tools (`src/tools/builtin/core-files/tasks.ts`).
//
// Tasks carry stable ids, reciprocal dependency edges (`blocks` /
// `blockedBy`), an owner and metadata. One store is created per Agent session
// and survives the tool map being rebuilt between turns. A session rebuilt from
// its saved conversation reads its tasks back from it (`restoreSessionTasks`).

import type { ConversationMessage } from "../../shared/wire/conversation.ts"

export type TaskStatus = "pending" | "in_progress" | "completed"

export interface SessionTask {
  id: string
  subject: string
  description: string
  status: TaskStatus
  /** Ids of the tasks this one blocks. */
  blocks: string[]
  /** Ids of the tasks that must complete before this one can. */
  blockedBy: string[]
  createdAt: number
  updatedAt: number
  activeForm?: string
  owner?: string
  metadata?: Record<string, unknown>
}

export interface TaskCreateInput {
  subject: string
  description: string
  activeForm?: string | undefined
  metadata?: Record<string, unknown> | undefined
}

export interface TaskUpdateInput {
  taskId: string
  /** `"deleted"` removes the task and its edges. */
  status?: TaskStatus | "deleted" | undefined
  subject?: string | undefined
  description?: string | undefined
  /** `null` clears it. */
  activeForm?: string | null | undefined
  addBlocks?: string[] | undefined
  removeBlocks?: string[] | undefined
  addBlockedBy?: string[] | undefined
  removeBlockedBy?: string[] | undefined
  /** `null` clears it. */
  owner?: string | null | undefined
  metadata?: Record<string, unknown> | undefined
}

export interface DeletedTask {
  id: string
  deleted: true
}

export interface SessionTaskStore {
  create(input: TaskCreateInput): SessionTask
  get(taskId: string): SessionTask | undefined
  list(): SessionTask[]
  update(input: TaskUpdateInput): SessionTask | DeletedTask
}

function cloneTask(task: SessionTask): SessionTask {
  return {
    ...task,
    blocks: [...task.blocks],
    blockedBy: [...task.blockedBy],
    ...(task.metadata ? { metadata: { ...task.metadata } } : {}),
  }
}

function unique(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])]
}

/** The tasks a saved conversation left behind, for a rebuilt session's store. */
export interface RestoredTasks {
  tasks: SessionTask[]
  /** Above every id the conversation has seen, so none is handed out twice. */
  nextId: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** A tool result's JSON body, or its text when it is prose. Null for an error. */
function resultBody(output: unknown): { json: Record<string, unknown>; text: string } | null {
  const { type, value } = asRecord(output)
  if (typeof type === "string" && type.startsWith("error")) return null
  if (type === "execution-denied") return null
  if (type === "json") return { json: asRecord(value), text: "" }
  const text = Array.isArray(value)
    ? value.map((part) => String(asRecord(part).text ?? "")).join("\n")
    : typeof value === "string"
      ? value
      : typeof output === "string"
        ? output
        : ""
  try {
    return { json: asRecord(JSON.parse(text)), text }
  } catch {
    return { json: {}, text }
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []
}

function storedTask(value: unknown): SessionTask | null {
  const raw = asRecord(value)
  if (typeof raw.id !== "string" || typeof raw.subject !== "string") return null
  const status = raw.status
  const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
  return {
    id: raw.id,
    subject: raw.subject,
    description: typeof raw.description === "string" ? raw.description : "",
    status: status === "in_progress" || status === "completed" ? status : "pending",
    blocks: strings(raw.blocks),
    blockedBy: strings(raw.blockedBy),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : updatedAt,
    updatedAt,
    ...(typeof raw.activeForm === "string" ? { activeForm: raw.activeForm } : {}),
    ...(typeof raw.owner === "string" ? { owner: raw.owner } : {}),
    ...(raw.metadata && typeof raw.metadata === "object"
      ? { metadata: { ...asRecord(raw.metadata) } }
      : {}),
  }
}

const TASK_TOOL = /(?:^|__)(TaskCreate|TaskGet|TaskList|TaskUpdate)$/

/**
 * Read the task graph back from a saved conversation's tool results. Without
 * it a rebuilt session numbers its tasks from 1 again, so the ids the model
 * can still read in its history name other tasks. The Agent SDK's own tools
 * answer in prose, so for those the call's input says what changed.
 */
export function restoreSessionTasks(
  messages: readonly ConversationMessage[] | undefined
): RestoredTasks | undefined {
  const calls = new Map<string, Record<string, unknown>>()
  const tasks = new Map<string, SessionTask>()
  let highest = 0
  const sawId = (id: unknown) => {
    const n = Number(id)
    if (Number.isSafeInteger(n) && n > highest) highest = n
  }
  for (const message of messages ?? []) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content.map(asRecord)) {
      const name = typeof part.toolName === "string" ? TASK_TOOL.exec(part.toolName)?.[1] : null
      if (!name || typeof part.toolCallId !== "string") continue
      if (part.type === "tool-call") {
        calls.set(part.toolCallId, asRecord(part.input))
        continue
      }
      if (part.type !== "tool-result") continue
      const body = resultBody(part.output)
      if (!body) continue
      const input = calls.get(part.toolCallId) ?? {}
      if (name === "TaskList") {
        if (!Array.isArray(body.json.tasks)) continue
        tasks.clear()
        for (const task of body.json.tasks.map(storedTask)) if (task) tasks.set(task.id, task)
      } else if (name === "TaskCreate") {
        const id = asRecord(body.json.task).id ?? /#(\d+)/.exec(body.text)?.[1]
        sawId(id)
        const task = storedTask({ ...input, id, status: "pending" })
        if (task) tasks.set(task.id, task)
      } else {
        const stated = asRecord(body.json.task)
        const known = tasks.get(String(input.taskId))
        const applied = known && /^updated task/i.test(body.text) ? known : undefined
        if (stated.deleted === true) tasks.delete(String(stated.id))
        else if (applied && input.status === "deleted") tasks.delete(applied.id)
        else {
          const task = storedTask(applied ? patched(applied, input) : stated)
          if (!task) continue
          tasks.set(task.id, task)
          relink(tasks, task)
        }
      }
      for (const id of tasks.keys()) sawId(id)
    }
  }
  if (highest === 0) return undefined
  // An edge to a task the conversation no longer shows would block forever.
  for (const task of tasks.values()) {
    task.blocks = task.blocks.filter((id) => tasks.has(id))
    task.blockedBy = task.blockedBy.filter((id) => tasks.has(id))
  }
  return { tasks: [...tasks.values()], nextId: highest + 1 }
}

function patched(task: SessionTask, input: Record<string, unknown>): Record<string, unknown> {
  const { addBlocks, addBlockedBy, taskId: _taskId, ...fields } = input
  return {
    ...task,
    ...fields,
    status: input.status ?? task.status,
    blocks: unique([...task.blocks, ...strings(addBlocks)]),
    blockedBy: unique([...task.blockedBy, ...strings(addBlockedBy)]),
  }
}

/** Make the other ends of `task`'s edges agree with it. */
function relink(tasks: Map<string, SessionTask>, task: SessionTask): void {
  const keep = (ids: string[], linked: boolean) => {
    const rest = ids.filter((id) => id !== task.id)
    return linked ? [...rest, task.id] : rest
  }
  for (const other of tasks.values()) {
    if (other.id === task.id) continue
    other.blockedBy = keep(other.blockedBy, task.blocks.includes(other.id))
    other.blocks = keep(other.blocks, task.blockedBy.includes(other.id))
  }
}

/** Create an isolated task graph for one Agent session. */
export function createSessionTaskStore({
  now = Date.now,
  restored,
}: { now?: () => number; restored?: RestoredTasks | undefined } = {}): SessionTaskStore {
  const tasks = new Map((restored?.tasks ?? []).map((task) => [task.id, cloneTask(task)]))
  let nextId = restored?.nextId ?? 1

  function requireTask(taskId: string): SessionTask {
    const task = tasks.get(String(taskId))
    if (!task) throw new Error(`task ${taskId} not found`)
    return task
  }

  function reaches(graph: Map<string, Set<string>>, startId: string, targetId: string): boolean {
    const queue = [String(startId)]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const id = queue.shift()!
      if (id === String(targetId)) return true
      if (seen.has(id)) continue
      seen.add(id)
      queue.push(...(graph.get(id) ?? []))
    }
    return false
  }

  function validateProjectedEdges(
    task: SessionTask,
    input: TaskUpdateInput,
    addBlocks: string[],
    addBlockedBy: string[]
  ): void {
    const graph = new Map([...tasks.values()].map((entry) => [entry.id, new Set(entry.blocks)]))
    for (const blockedId of unique(input.removeBlocks)) graph.get(task.id)?.delete(blockedId)
    for (const blockerId of unique(input.removeBlockedBy)) graph.get(blockerId)?.delete(task.id)

    const additions: [string, string][] = [
      ...addBlocks.map((blockedId): [string, string] => [task.id, blockedId]),
      ...addBlockedBy.map((blockerId): [string, string] => [blockerId, task.id]),
    ]
    for (const [blockerId, blockedId] of additions) {
      const blocker = requireTask(blockerId)
      const blocked = requireTask(blockedId)
      if (blocker.id === blocked.id) throw new Error(`task ${blocker.id} cannot depend on itself`)
      if (reaches(graph, blocked.id, blocker.id)) {
        throw new Error(`dependency cycle: task ${blocker.id} cannot block task ${blocked.id}`)
      }
      graph.get(blocker.id)!.add(blocked.id)
    }
    // A completed task has no unfinished prerequisite, whichever side changed.
    const completed = (id: string) =>
      (id === task.id && input.status ? input.status : tasks.get(id)?.status) === "completed"
    if (completed(task.id)) {
      const incomplete = [...graph]
        .filter(([id, blocked]) => blocked.has(task.id) && !completed(id))
        .map(([id]) => id)
      if (incomplete.length > 0) {
        throw new Error(
          input.status === "completed"
            ? `task ${task.id} is still blocked by task ${incomplete.join(", ")}`
            : `task ${task.id} is completed and cannot start waiting for unfinished task ${incomplete.join(", ")}; set task ${task.id} back to in_progress in the same update`
        )
      }
    } else {
      const finished = [...(graph.get(task.id) ?? [])].filter(completed)
      if (finished.length > 0) {
        const ids = finished.join(", ")
        throw new Error(
          `task ${ids} was completed on the condition that task ${task.id} is; set task ${ids} back to pending or in_progress first, or drop the dependency`
        )
      }
    }
  }

  function create({ subject, description, activeForm, metadata }: TaskCreateInput): SessionTask {
    const id = String(nextId++)
    const timestamp = now()
    const task: SessionTask = {
      id,
      subject,
      description,
      status: "pending",
      blocks: [],
      blockedBy: [],
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(activeForm ? { activeForm } : {}),
      ...(metadata ? { metadata: { ...metadata } } : {}),
    }
    tasks.set(id, task)
    return cloneTask(task)
  }

  function get(taskId: string): SessionTask | undefined {
    const task = tasks.get(String(taskId))
    return task ? cloneTask(task) : undefined
  }

  function list(): SessionTask[] {
    return [...tasks.values()].map(cloneTask)
  }

  function removeEdge(blockerId: string, blockedId: string, timestamp: number): void {
    const blocker = tasks.get(String(blockerId))
    const blocked = tasks.get(String(blockedId))
    if (blocker) {
      blocker.blocks = blocker.blocks.filter((id) => id !== String(blockedId))
      blocker.updatedAt = timestamp
    }
    if (blocked) {
      blocked.blockedBy = blocked.blockedBy.filter((id) => id !== String(blockerId))
      blocked.updatedAt = timestamp
    }
  }

  function addEdge(blockerId: string, blockedId: string, timestamp: number): void {
    const blocker = requireTask(blockerId)
    const blocked = requireTask(blockedId)
    if (!blocker.blocks.includes(blocked.id)) blocker.blocks.push(blocked.id)
    if (!blocked.blockedBy.includes(blocker.id)) blocked.blockedBy.push(blocker.id)
    blocker.updatedAt = timestamp
    blocked.updatedAt = timestamp
  }

  function remove(task: SessionTask): DeletedTask {
    const timestamp = now()
    for (const blockedId of [...task.blocks]) removeEdge(task.id, blockedId, timestamp)
    for (const blockerId of [...task.blockedBy]) removeEdge(blockerId, task.id, timestamp)
    tasks.delete(task.id)
    return { id: task.id, deleted: true }
  }

  function update(input: TaskUpdateInput): SessionTask | DeletedTask {
    const task = requireTask(input.taskId)
    if (input.status === "deleted") return remove(task)

    const addBlocks = unique(input.addBlocks)
    const addBlockedBy = unique(input.addBlockedBy)
    // Validate the entire mutation before changing any edge, so a bad final id
    // cannot leave a half-applied dependency graph.
    validateProjectedEdges(task, input, addBlocks, addBlockedBy)

    const timestamp = now()
    for (const blockedId of unique(input.removeBlocks)) removeEdge(task.id, blockedId, timestamp)
    for (const blockerId of unique(input.removeBlockedBy)) {
      removeEdge(blockerId, task.id, timestamp)
    }
    for (const blockedId of addBlocks) addEdge(task.id, blockedId, timestamp)
    for (const blockerId of addBlockedBy) addEdge(blockerId, task.id, timestamp)

    if (input.status) task.status = input.status
    if (input.subject !== undefined) task.subject = input.subject
    if (input.description !== undefined) task.description = input.description
    if (input.activeForm !== undefined) {
      if (input.activeForm === null) delete task.activeForm
      else task.activeForm = input.activeForm
    }
    if (input.owner !== undefined) {
      if (input.owner === null) delete task.owner
      else task.owner = input.owner
    }
    if (input.metadata !== undefined) task.metadata = { ...input.metadata }
    task.updatedAt = timestamp
    return cloneTask(task)
  }

  return { create, get, list, update }
}
