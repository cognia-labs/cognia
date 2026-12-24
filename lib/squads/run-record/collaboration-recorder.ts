/**
 * Writes what a Squad's members plan and say into the run's own trajectory.
 *
 * The board and the mailbox are the team's, live in memory, and are rewritten
 * by the next run. This watches them while one run works and appends each
 * change to `agentTeamTrajectory`, so the run can be read back later, on this
 * device or through a Host's projection.
 *
 * It subscribes to the store rather than asking every writer to report: the
 * scheduler, the review gate, the collaboration tools and a person on the
 * board all change the same rows. One Squad has one live run, so a team's
 * changes during the run are that run's.
 *
 * Recording never fails the work. An event that cannot be stored waits, in
 * order, for the next change or the end of the run; what a crash loses is
 * covered by the whole plan a resumed run records first.
 */

import type {
  CollaborationKind,
  CollaborationMember,
  CollaborationPayloads,
  CollaborationTask,
} from "@cognia/agent-orchestration/collaboration-events"
import type {
  AgentTeamMessage,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"

import { redactTeamTextForPersistence } from "../persisted-text"
import { isTaskInRunScope } from "../squad/task-scope"

/** Longest title and message text kept inline on an event. */
export const RECORDED_TITLE_CHARS = 200
export const RECORDED_MESSAGE_CHARS = 1_000

/** The slice of the agent-team store the recorder reads. */
export interface RecordedTeamState {
  tasks: Readonly<Record<string, AgentTeamTask>>
  teammates: Readonly<Record<string, AgentTeammate>>
  messages: Readonly<Record<string, AgentTeamMessage>>
}

export interface TeamStateSource {
  getState(): RecordedTeamState
  subscribe(listener: (state: RecordedTeamState) => void): () => void
}

export interface CollaborationRecorderInput {
  runId: string
  teamId: string
  taskScope?: readonly string[]
  /** A run an earlier leg already recorded. */
  resumed?: boolean
}

interface RecordedEvent {
  runId: string
  kind: CollaborationKind
  correlationId: string
  payload: Record<string, unknown>
  createdAt: number
}

export interface CollaborationRecorderDeps {
  source: TeamStateSource
  append?: (event: RecordedEvent) => Promise<unknown>
  now?: () => number
}

export interface CollaborationRecorder {
  /** Stop watching and wait for everything already seen to be written. */
  stop(): Promise<void>
}

async function defaultAppend(event: RecordedEvent): Promise<unknown> {
  const { appendAgentTeamTrajectory } = await import("@/lib/db/agent-team-runtime")
  return appendAgentTeamTrajectory(event)
}

/** Text safe to store, shortened; `undefined` when the redaction gate refuses it. */
function recordedText(text: string, limit: number): string | undefined {
  const safe = redactTeamTextForPersistence(text)
  if (safe === undefined) return undefined
  return safe.length > limit ? `${safe.slice(0, limit - 1)}…` : safe
}

/** `scheduler:<run>:<task>` holds a task for dispatch; it is nobody's name. */
function claimant(task: AgentTeamTask): string | undefined {
  return task.claimedBy && !task.claimedBy.startsWith("scheduler:") ? task.claimedBy : undefined
}

function recordTask(task: AgentTeamTask): CollaborationTask {
  const holder = claimant(task)
  return {
    id: task.id,
    title: recordedText(task.title, RECORDED_TITLE_CHARS) ?? "",
    ...(task.stage ? { stage: recordedText(task.stage, RECORDED_TITLE_CHARS) ?? "" } : {}),
    dependencies: [...task.dependencies],
    ...(task.assignedTo ? { assignedTo: task.assignedTo } : {}),
    ...(holder ? { claimedBy: holder } : {}),
    ...(task.offer ? { offeredTo: task.offer.toId } : {}),
    status: task.status,
    order: task.order,
  }
}

const TASK_FIELDS = [
  "title",
  "stage",
  "dependencies",
  "assignedTo",
  "claimedBy",
  "offeredTo",
  "status",
  "order",
] as const satisfies readonly (keyof CollaborationTask)[]

function changedFields(before: CollaborationTask, after: CollaborationTask): string[] {
  return TASK_FIELDS.filter(
    (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field])
  )
}

type Delivery = CollaborationPayloads["peer_message_delivered"]

/** The delivery outcome `team_send_message` stamps on the stored message. */
function deliveryOf(message: AgentTeamMessage, runId: string): Delivery | undefined {
  const delivery = message.metadata?.delivery as
    | {
        runId?: string
        status?: Delivery["outcome"]
        receipts?: { id: string; recipientId: string; status: "delivered" | "queued" }[]
      }
    | undefined
  if (!delivery?.status || delivery.runId !== runId) return undefined
  return {
    messageId: message.id,
    outcome: delivery.status,
    receipts: (delivery.receipts ?? []).map((receipt) => ({
      id: receipt.id,
      toId: receipt.recipientId,
      status: receipt.status,
    })),
  }
}

export function startCollaborationRecorder(
  input: CollaborationRecorderInput,
  deps: CollaborationRecorderDeps
): CollaborationRecorder {
  const { runId, teamId } = input
  const append = deps.append ?? defaultAppend
  const now = deps.now ?? Date.now

  const readTasks = (state: RecordedTeamState): Map<string, CollaborationTask> =>
    new Map(
      Object.values(state.tasks)
        .filter((task) => task.teamId === teamId && isTaskInRunScope(task, input))
        .sort((a, b) => a.order - b.order)
        .map((task) => [task.id, recordTask(task)])
    )
  const readMembers = (state: RecordedTeamState): CollaborationMember[] =>
    Object.values(state.teammates)
      .filter((member) => member.teamId === teamId)
      .map((member) => ({
        id: member.id,
        name: recordedText(member.name, RECORDED_TITLE_CHARS) ?? "",
        role: member.role,
      }))

  const initial = deps.source.getState()
  let tasks = readTasks(initial)
  let lastTasks = initial.tasks
  let lastMessages = initial.messages
  // Messages from before this leg belong to an earlier run or were recorded by it.
  const seenMessages = new Set(Object.keys(initial.messages))
  const settledMessages = new Set<string>()
  const outbox: RecordedEvent[] = []
  let sequence = 0
  let queue: Promise<void> = Promise.resolve()

  const drain = async (): Promise<void> => {
    try {
      while (outbox.length > 0) {
        await append(outbox[0]!)
        outbox.shift()
      }
    } catch {
      // Kept at the head, so nothing later is written before it.
    }
  }

  function write<K extends CollaborationKind>(kind: K, payload: CollaborationPayloads[K]): void {
    const createdAt = now()
    outbox.push({
      runId,
      kind,
      correlationId: `collaboration:${createdAt}:${(sequence += 1)}`,
      payload: payload as unknown as Record<string, unknown>,
      createdAt,
    })
    queue = queue.then(drain)
  }

  const observeTasks = (state: RecordedTeamState): void => {
    const next = readTasks(state)
    const previous = tasks
    tasks = next
    for (const [id, task] of next) {
      const before = previous.get(id)
      if (!before) write("task_changed", { change: "added", task, fields: [] })
      else {
        const fields = changedFields(before, task)
        if (fields.length > 0) write("task_changed", { change: "updated", task, fields })
      }
    }
    for (const [id, task] of previous)
      if (!next.has(id)) write("task_changed", { change: "removed", task, fields: [] })
  }

  const observeMessages = (state: RecordedTeamState): void => {
    for (const message of Object.values(state.messages)) {
      if (message.teamId !== teamId || settledMessages.has(message.id)) continue
      if (!seenMessages.has(message.id)) {
        seenMessages.add(message.id)
        const text = recordedText(message.content, RECORDED_MESSAGE_CHARS)
        write("peer_message", {
          messageId: message.id,
          fromId: message.senderId,
          ...(message.recipientId ? { toId: message.recipientId } : {}),
          messageType: message.type,
          ...(message.taskId ? { taskId: message.taskId } : {}),
          ...(text === undefined ? { withheld: true as const } : { text }),
        })
      }
      const delivery = deliveryOf(message, runId)
      if (delivery) {
        settledMessages.add(message.id)
        write("peer_message_delivered", delivery)
      }
    }
  }

  write("plan_recorded", {
    reason: input.resumed ? "resumed" : "started",
    tasks: [...tasks.values()],
    members: readMembers(initial),
  })
  const unsubscribe = deps.source.subscribe((state) => {
    // Most store writes touch neither; compare references before reading rows.
    if (state.tasks !== lastTasks) {
      lastTasks = state.tasks
      observeTasks(state)
    }
    if (state.messages !== lastMessages) {
      lastMessages = state.messages
      observeMessages(state)
    }
  })

  return {
    async stop() {
      unsubscribe()
      queue = queue.then(drain)
      await queue
    },
  }
}
