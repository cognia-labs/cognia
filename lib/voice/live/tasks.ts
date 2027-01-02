/**
 * The work a call hands over, and the four tools the voice model has for it
 * (ADR-0290 §2): start, look at, tell something to, and stop. The work is a
 * board task like any other (ADR-0288). What the model says about a task is what
 * the board says: all this keeps is which work a lone "stop" holds back.
 *
 * A task is named the way a person names it: by its number in the call's list,
 * or by its title. When that fits several, the answer is the choice to ask
 * about, never a guess.
 */

import Dexie from "dexie"
import { loggers } from "@cognia/logging"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import type { AgentTask } from "@/types/agent/agent-task"
import { readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import type { AgentTaskGestureDenial, AgentTaskGestureOutcome } from "@/lib/agent-tasks/dispatch"
import {
  carryOut,
  openRequests,
  readBoardTask,
  retryRequest,
  reworkRequest,
  stopRequest,
  type AssistantRequest,
  type BoardTask,
} from "@/lib/agent-tasks/supervise"
import { agentTaskAttemptRunId, listAgentTasksStartedFrom } from "@/lib/db/agent-tasks"
import { listExecutionRunEventsRange } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { isComputerUseTool } from "@/lib/policy/risk/classify-risk"

import { screenTaskText, startVoiceTask } from "./task-start"
import type { RealtimeToolExecutionRequest, RealtimeToolExecutionResult } from "./tool-runtime"
import type { PluginToolEntry } from "./tools"

/** The call, as far as its tasks are concerned. */
export interface VoiceTaskCall {
  callId: string
  /** The chat the call belongs to, if it has one yet. */
  chatId(): string | undefined
  /** The same, made now for a call that started in a blank chat. */
  ensureChat(): Promise<string>
}

/** Longest result read back. The whole text is on the task. */
const RESULT_MAX = 1_500
/** Most tasks told at once. */
const LIST_MAX = 10

const TASK_REFERENCE = {
  type: "string",
  description:
    "The task: its number from check_tasks, such as 2, or words from its title. Leave out when there is only one it can be.",
} as const

/** The owner named for the tools the call itself provides. */
const OWNER = "cognia-live-voice"

const START = "start_task"
export const CHECK_TASKS = "check_tasks"
const TELL = "tell_task"
const STOP = "stop_task"

export const VOICE_TASK_TOOLS: readonly PluginToolEntry[] = [
  {
    name: START,
    pluginId: OWNER,
    access: "write",
    description:
      "Hand work over to the chat's assistant: anything that changes files, runs commands, operates an application on the user's screen, sends something, or takes more than a quick lookup. It runs in the background and goes on after the call. Start it without asking first, once the request is clear, and say what you started. The same request again starts another task.",
    jsonSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "A few words that name the task." },
        task: {
          type: "string",
          description:
            "What to do, complete and in the user's own terms, with every name, file and condition they gave. Whoever does it also gets the last things said here.",
        },
        desktop: {
          type: "boolean",
          description:
            "True when it has to look at or operate an application on the user's screen. It then works in the one window the user chose for this, and one such task runs at a time. Leave out for anything files, commands or the web can do.",
        },
      },
      required: ["title", "task"],
      additionalProperties: false,
    },
  },
  {
    name: CHECK_TASKS,
    pluginId: OWNER,
    access: "read",
    description:
      "Look at the tasks started from this chat: their numbers, what state they are in, whether one waits for the user's permission. With a task, also its result. Never say how a task stands without looking. You cannot give a permission: the app asks the user for it and takes the answer itself.",
    jsonSchema: {
      type: "object",
      properties: { task: TASK_REFERENCE },
      additionalProperties: false,
    },
  },
  {
    name: TELL,
    pluginId: OWNER,
    access: "write",
    description:
      "Tell a task something more. One that works gets it now. One that was stopped or failed goes on with it, also without a message. One that has finished is done again with what has to change.",
    jsonSchema: {
      type: "object",
      properties: {
        task: TASK_REFERENCE,
        message: { type: "string", description: "What the user wants changed or added." },
      },
      additionalProperties: false,
    },
  },
  {
    name: STOP,
    pluginId: OWNER,
    access: "write",
    description:
      "Stop one task the user names. What it did so far is kept, and tell_task lets it go on. Say that it stopped only when the answer says so.",
    jsonSchema: {
      type: "object",
      properties: { task: TASK_REFERENCE },
      additionalProperties: false,
    },
  },
]

export const VOICE_TASK_TOOL_NAMES: ReadonlySet<string> = new Set(
  VOICE_TASK_TOOLS.map(({ name }) => name)
)

/** A task of the chat, with the number people call it by. */
export interface NumberedTask {
  number: number
  task: AgentTask
  /** What its running attempt waits for a person to allow. */
  approvals: readonly ExecutionRunInterrupt[]
}

const runOf = (task: AgentTask) =>
  task.status === "in_progress" && task.activeAttemptId
    ? agentTaskAttemptRunId(task.activeAttemptId)
    : undefined

/**
 * The tasks started from the chat. A task keeps its number while the chat has
 * it. Reads the database and nothing else, so a live query can follow it.
 */
export async function listCallTasks(chatId: string): Promise<NumberedTask[]> {
  const tasks = await listAgentTasksStartedFrom(chatId)
  const running = tasks.flatMap((task) => runOf(task) ?? [])
  const open = running.length
    ? await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .anyOf(running.map((runId) => [runId, "pending"]))
        .sortBy("createdAt")
    : []
  return tasks.map((task, index) => ({
    number: index + 1,
    task,
    approvals: open.filter(({ runId }) => runId === runOf(task)),
  }))
}

/** The task whose agent works in this conversation now. The desktop asks for its work. */
export function taskAtWorkIn<T extends NumberedTask>(
  tasks: readonly T[],
  conversation: string | null | undefined
): T | undefined {
  if (!conversation) return undefined
  return tasks.find(
    ({ task }) => task.status === "in_progress" && task.conversationId === conversation
  )
}

/**
 * The tasks that matter during a call: what is still worked on, and what
 * changed since the call began.
 */
export function tasksOfCall(
  tasks: readonly NumberedTask[],
  since: number,
  queued: ReadonlySet<string> = new Set()
): NumberedTask[] {
  return tasks.filter(
    ({ task }) => task.status === "in_progress" || queued.has(task.id) || task.updatedAt >= since
  )
}

const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim()

/** The tasks a person can mean by these words. */
export function matchTasks(
  tasks: readonly NumberedTask[],
  reference: string | undefined
): NumberedTask[] {
  const words = plain(reference ?? "")
  if (!words) return [...tasks]
  const number = /^#?(\d+)$/.exec(words)?.[1]
  if (number) return tasks.filter((entry) => entry.number === Number(number))
  const titled = (fits: (title: string) => boolean) =>
    tasks.filter(({ task }) => fits(plain(task.title)))
  const exact = titled((title) => title === words)
  return exact.length ? exact : titled((title) => title.includes(words) || words.includes(title))
}

/** The state of a task in words, with what it waits for. */
function standingOf({ approvals }: NumberedTask, { task, queued }: BoardTask) {
  switch (task.status) {
    case "in_progress":
      if (task.pauseRequestedAt !== undefined) return { state: "told to stop, still working" }
      return approvals.length
        ? {
            state: "waits for the user's permission",
            permission: approvals.map(({ title }) => title).join("; "),
          }
        : { state: "working" }
    case "pending":
      return { state: queued ? "waits for a free slot" : "not started" }
    case "review":
      return { state: "finished, the user has to check the result" }
    case "paused":
      return { state: "stopped" }
    default:
      return { state: task.status }
  }
}

async function boardOf({ task }: NumberedTask): Promise<BoardTask> {
  const board = await readBoardTask(task.id)
  if (!board) throw new Error("That task was deleted.")
  return board
}

async function summaryOf(entry: NumberedTask) {
  const board = await boardOf(entry)
  return {
    number: entry.number,
    title: board.task.title,
    ...standingOf(entry, board),
    ...(board.task.resultPreview ? { result: board.task.resultPreview } : {}),
  }
}

/** One task the reference fits, or the answer that asks which. */
async function oneOf(
  chatId: string | undefined,
  reference: string | undefined,
  /** With several, only those that can take the request are meant. */
  fits: (board: BoardTask) => boolean
): Promise<{ entry: NumberedTask; board: BoardTask } | { ask: Record<string, unknown> }> {
  const tasks = chatId ? await listCallTasks(chatId) : []
  if (!tasks.length) return { ask: { status: "no-tasks", say: "Nothing was started here yet." } }
  const meant = await Promise.all(
    matchTasks(tasks, reference).map(async (entry) => ({ entry, board: await boardOf(entry) }))
  )
  const able = meant.filter(({ board }) => fits(board))
  const [only, more] = able.length ? able : meant
  if (only && !more) return only
  return {
    ask: {
      status: only ? "which-task" : "no-such-task",
      say: only
        ? "Several tasks fit. Ask the user which one, by number and title."
        : "No task fits. Tell the user which ones there are.",
      tasks: await Promise.all(
        (only ? (able.length ? able : meant).map(({ entry }) => entry) : tasks)
          .slice(-LIST_MAX)
          .map(summaryOf)
      ),
    },
  }
}

/** What to say about a refusal. Any other is told by its name. */
const REFUSED: Partial<Record<AgentTaskGestureDenial, string>> = {
  "desktop-busy":
    "Another task uses the desktop, and one works there at a time. The user can wait for it, or have it stopped.",
  "window-gone":
    "The window it works in was closed in this moment. Nothing was started. Tell it to go on again, and the user can choose another window.",
  "still-running": "It was told to stop and has not stopped yet. Do not say that it stopped.",
  "ended-first": "It ended before the stop reached it.",
  "not-delivered":
    "The agent on this task takes nothing while it works, so it did not get this. Offer to stop it and go on with the new instruction.",
  "no-running-attempt": "Nobody works on it at the moment, so it did not get this.",
  "person-required": "The user has to decide this in the task's own window.",
  "not-started": "It is kept for the next attempt, which did not start.",
  "did-not-start": "It is on the task board and did not start. The user can start it there.",
  "delivery-owned": "It belongs to a delivery, which is judged as a whole.",
}

function told(
  entry: { number?: number; task: Pick<AgentTask, "title"> },
  outcome: AgentTaskGestureOutcome,
  done: string
) {
  const named = {
    ...(entry.number ? { number: entry.number } : {}),
    title: entry.task.title,
  }
  if (outcome.ok) {
    return { ...named, status: outcome.start === "queued" ? "waits for a free slot" : done }
  }
  return {
    ...named,
    status: "not-done",
    reason: outcome.reason,
    say: REFUSED[outcome.reason] ?? outcome.message ?? "It did not work.",
  }
}

const VOICE_ACTOR = { kind: "agent" as const, label: "Live voice" }

async function start(call: VoiceTaskCall, { callId, args, signal }: RealtimeToolExecutionRequest) {
  const chatId = await call.ensureChat()
  const { task, start: outcome } = await startVoiceTask({
    chatId,
    callId: call.callId,
    requestId: callId,
    title: text(args.title) || text(args.task),
    instructions: text(args.task),
    ...(args.desktop === true ? { desktop: true } : {}),
    signal,
  })
  const number = (await listCallTasks(chatId)).find((entry) => entry.task.id === task.id)?.number
  return told({ number, task }, outcome ?? { ok: true }, "started")
}

async function check(call: VoiceTaskCall, reference: string | undefined) {
  const chatId = call.chatId()
  if (!reference) {
    const tasks = chatId ? await listCallTasks(chatId) : []
    return { tasks: await Promise.all(tasks.slice(-LIST_MAX).map(summaryOf)) }
  }
  const found = await oneOf(chatId, reference, () => true)
  if ("ask" in found) return found.ask
  const latest = found.board.attempts.at(-1)
  const { text: result } = readAttemptResult(latest?.result)
  return {
    ...(await summaryOf(found.entry)),
    ...(result ? { result: result.slice(0, RESULT_MAX) } : {}),
    ...(result && result.length > RESULT_MAX ? { more: "The rest is on the task." } : {}),
    ...(latest?.status === "failed" && latest.errorMessage ? { error: latest.errorMessage } : {}),
  }
}

async function assertBoardIsHere(): Promise<void> {
  const { isHostCopy } = await import("@/lib/execution/dispatch-transport")
  if (!isHostCopy()) return
  throw new Error(
    "The task runs on another computer. The user can do this in the task list on the screen."
  )
}

/** What telling this task something comes to, as it stands. */
function requestOf(board: BoardTask, message: string): AssistantRequest | { say: string } {
  const [open] = openRequests(board)
  const latest = board.attempts.at(-1)
  if (board.task.status === "in_progress") {
    return message
      ? { kind: "comment", text: message, sendTo: "agent" }
      : { say: "It works already. Ask the user what it should be told." }
  }
  // It never ran: the person asks for its start.
  if (board.task.status === "pending" && !latest && !board.queued) return { kind: "start" }
  if (open === "retry" && latest) return retryRequest(board, latest.id, message || undefined)
  if (open === "rework" && latest) {
    return message
      ? reworkRequest(latest.id, message)
      : { say: "It has finished. Ask the user what has to change." }
  }
  return { say: "It cannot take this in the state it is in." }
}

function isRequest(request: AssistantRequest | { say: string }): request is AssistantRequest {
  return request === "withdraw" || !("say" in request)
}

async function tell(call: VoiceTaskCall, reference: string | undefined, spoken: string) {
  const message = spoken && screenTaskText(spoken, "message")
  const found = await oneOf(call.chatId(), reference, (board) =>
    isRequest(requestOf(board, message || "anything"))
  )
  if ("ask" in found) return found.ask
  await assertBoardIsHere()
  const request = requestOf(found.board, message)
  if (!isRequest(request)) {
    return { ...(await summaryOf(found.entry)), status: "not-done", say: request.say }
  }
  const { id } = found.entry.task
  const delivered = request !== "withdraw" && request.kind === "comment"
  if (!delivered) await (await import("./desktop-task")).renewDesktopWindow(found.entry.task)
  const outcome = await carryOut(id, request, { by: VOICE_ACTOR })
  if (outcome.ok) for (const { attempts } of holds.values()) attempts.delete(id)
  return told(found.entry, outcome, delivered ? "delivered" : "works on it again")
}

/** Stop a task of a call. One that never began has nothing to keep, so it leaves the open work. */
export function stopCallTask({
  task,
  queued,
}: Pick<BoardTask, "queued"> & { task: Pick<AgentTask, "latestAttemptNo"> }): AssistantRequest {
  return queued && !task.latestAttemptNo
    ? { kind: "move", to: "cancelled" }
    : stopRequest({ queued })
}

/** The work of a chat that a lone "stop" keeps off the desktop. */
interface DesktopHold {
  /** The attempt of each task it is about. */
  attempts: Map<string, number>
  end(): void
}
const holds = new Map<string, DesktopHold>()

/** What to say of a task whose stop did not come about. Nothing when it had ended by itself. */
async function takeOffDesktop(entry: NumberedTask): Promise<string | undefined> {
  try {
    const board = await boardOf(entry)
    if (!openRequests(board).includes("stop")) return undefined
    const outcome = await carryOut(entry.task.id, stopRequest(board), {
      by: { kind: "human" },
      confirmed: true,
    })
    if (outcome.ok || outcome.reason === "ended-first") return undefined
    return REFUSED[outcome.reason] ?? outcome.message ?? CANNOT_STOP
  } catch (error) {
    loggers.chat.error("live-voice.desktop-pause-failed", error)
    return CANNOT_STOP
  }
}
const CANNOT_STOP = "It could not be told to stop. The user has to stop it on the screen."

/**
 * A lone "stop" also takes the hands off the desktop. A task that operates it
 * or asks to is stopped now; one that is at work or waits for a slot, as soon as
 * it reaches for it. The rest of the work goes on. It counts for these attempts,
 * also after the call, until the person tells the task something more.
 */
export async function keepOffDesktop(
  chatId: string,
  /** What the person has to hear about one of the tasks. */
  tell: (entry: NumberedTask, fact: string) => void
): Promise<void> {
  const attempts = new Map<string, number>()
  for (const entry of await listCallTasks(chatId)) {
    const { task } = entry
    if (task.status === "in_progress") attempts.set(task.id, task.latestAttemptNo)
    else if (task.status === "pending" && (await boardOf(entry)).queued) {
      attempts.set(task.id, task.latestAttemptNo + 1)
    }
  }
  const before = holds.get(chatId)
  before?.end()
  for (const [id, attempt] of before?.attempts ?? []) {
    if (!attempts.has(id)) attempts.set(id, attempt)
  }
  if (!attempts.size) return

  const isOpen = ({ id, status, latestAttemptNo }: AgentTask) =>
    status === "in_progress"
      ? attempts.get(id) === latestAttemptNo
      : status === "pending" && attempts.get(id) === latestAttemptNo + 1
  /** How far the history of a run was read, and the ones that reached for the desktop. */
  const read = new Map<string, number>()
  const onDesktop = new Set<string>()
  const usesDesktop = async ({ task, approvals }: NumberedTask): Promise<boolean> => {
    const runId = runOf(task)
    if (!runId) return false
    if (approvals.some(({ toolName }) => toolName && isComputerUseTool(toolName))) return true
    if (!onDesktop.has(runId)) {
      const events = await listExecutionRunEventsRange(runId, read.get(runId) ?? 0, Infinity)
      read.set(runId, events.at(-1)?.seq ?? read.get(runId) ?? 0)
      const reached = events.some(({ payload }) => {
        const { toolName } = payload as { toolName?: unknown }
        return typeof toolName === "string" && isComputerUseTool(toolName)
      })
      if (reached) onDesktop.add(runId)
    }
    return onDesktop.has(runId)
  }

  const stopped = new Set<string>()
  let atOnce = true
  const hold: DesktopHold = {
    attempts,
    end: () => {
      subscription.unsubscribe()
      if (holds.get(chatId) === hold) holds.delete(chatId)
    },
  }
  holds.set(chatId, hold)
  // `Dexie.liveQuery`, not a named import: see `lib/attention/attention-store.ts`.
  const subscription = Dexie.liveQuery(async () => {
    const open = (await listCallTasks(chatId)).filter(({ task }) => isOpen(task))
    const reaching: NumberedTask[] = []
    for (const entry of open) if (await usesDesktop(entry)) reaching.push(entry)
    return { open: open.length, reaching }
  }).subscribe({
    next: ({ open, reaching }) => {
      const later = !atOnce
      atOnce = false
      for (const entry of reaching) {
        const { id } = entry.task
        if (stopped.has(id) || !attempts.has(id)) continue
        stopped.add(id)
        void takeOffDesktop(entry).then((wrong) => {
          if (wrong) tell(entry, wrong)
          else if (later) {
            tell(
              entry,
              "It wanted to use the desktop and was stopped, because the user had said stop. It goes on when they say so."
            )
          }
        })
      }
      if (!open) hold.end()
    },
    error: (error) => {
      loggers.chat.error("live-voice.desktop-hold-lost", error)
      hold.end()
    },
  })
}

async function stop(call: VoiceTaskCall, reference: string | undefined) {
  const canStop = (board: BoardTask) => openRequests(board).includes("stop")
  const found = await oneOf(call.chatId(), reference, canStop)
  if ("ask" in found) return found.ask
  if (!canStop(found.board)) return { ...(await summaryOf(found.entry)), status: "was not running" }
  await assertBoardIsHere()
  const outcome = await carryOut(found.entry.task.id, stopCallTask(found.board), {
    by: VOICE_ACTOR,
  })
  return told(found.entry, outcome, "stopped")
}

function text(value: unknown): string {
  if (typeof value === "number") return String(value)
  return typeof value === "string" ? value.trim() : ""
}

/** Answers that changed nothing. */
const NOTHING_DONE: ReadonlySet<string> = new Set([
  "not-done",
  "no-tasks",
  "no-such-task",
  "which-task",
  "was not running",
])

/** An answer, with whether what was asked for came about. */
function acted(answer: object): RealtimeToolExecutionResult {
  const { status, reason, number } = answer as { status: string; reason?: string; number?: number }
  return {
    result: answer,
    effect: {
      done: !NOTHING_DONE.has(status),
      what: reason ?? status,
      ...(number ? { task: number } : {}),
    },
  }
}

/** Run one of {@link VOICE_TASK_TOOLS}. */
export async function runVoiceTaskTool(
  call: VoiceTaskCall,
  request: RealtimeToolExecutionRequest
): Promise<RealtimeToolExecutionResult> {
  const reference = text(request.args.task) || undefined
  switch (request.name) {
    case START:
      return acted(await start(call, request))
    case CHECK_TASKS:
      return { result: await check(call, reference) }
    case TELL:
      return acted(await tell(call, reference, text(request.args.message)))
    case STOP:
      return acted(await stop(call, reference))
    default:
      return { error: `tool "${request.name}" is not available in this call` }
  }
}
