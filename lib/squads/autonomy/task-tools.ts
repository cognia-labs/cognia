/**
 * The tools a member of an autonomous Squad decides with (ADR-0278): read the
 * plan, take a task, hand one over, answer a handover, change the plan.
 *
 * Every answer is one short line for the model, and the plan is one line per
 * task: members read it often, so its size is what the mode costs.
 */

import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { SquadPlanLimit } from "@cognia/plugin-contract/types/execution/run"
import type { ModuleToolEntry } from "@/lib/modules/manifest-types"

import type { DeskMember, SquadPlanDesk } from "./desk"
import { MAX_ADDED_TASKS_PER_CHANGE } from "./plan-change"
import {
  answerOffer,
  claimTask,
  holderOf,
  isNotStarted,
  offerTask,
  releaseTask,
  type TaskMove,
} from "./task-board"

export const SQUAD_TASK_TOOL_NAMES = {
  listTasks: "task_list",
  claimTask: "task_claim",
  handOver: "task_hand_over",
  answerHandover: "task_answer_handover",
  changePlan: "task_change_plan",
} as const

type SquadTaskToolName = (typeof SQUAD_TASK_TOOL_NAMES)[keyof typeof SQUAD_TASK_TOOL_NAMES]

const NAMES: ReadonlySet<string> = new Set(Object.values(SQUAD_TASK_TOOL_NAMES))

export function isSquadTaskTool(name: string): name is SquadTaskToolName {
  return NAMES.has(name)
}

const taskId = { type: "string", description: "Task id from task_list." }
const refs = (description: string) => ({ type: "array", items: { type: "string" }, description })

export const SQUAD_TASK_TOOLS: ModuleToolEntry[] = [
  {
    name: SQUAD_TASK_TOOL_NAMES.listTasks,
    description:
      "The run's plan: every task, who holds it, what it waits for, the plan version and the tokens left.",
    jsonSchema: { type: "object", properties: {} },
  },
  {
    name: SQUAD_TASK_TOOL_NAMES.claimTask,
    description:
      "Take a task nobody holds, one at a time. It starts by itself after your current one, once what it waits for is done.",
    jsonSchema: { type: "object", properties: { taskId }, required: ["taskId"] },
  },
  {
    name: SQUAD_TASK_TOOL_NAMES.handOver,
    description:
      "Offer a task you hold and have not started to a member who fits it better. It stays yours until they accept. Without `to` it goes back to the plan for anyone.",
    jsonSchema: {
      type: "object",
      properties: {
        taskId,
        to: { type: "string", description: "Member id or name." },
        note: { type: "string", description: "Why, and what they need to know." },
      },
      required: ["taskId"],
    },
  },
  {
    name: SQUAD_TASK_TOOL_NAMES.answerHandover,
    description: "Accept or decline a task another member offered you.",
    jsonSchema: {
      type: "object",
      properties: { taskId, accept: { type: "boolean" } },
      required: ["taskId", "accept"],
    },
  },
  {
    name: SQUAD_TASK_TOOL_NAMES.changePlan,
    description: `Add or drop tasks when the work turns out different from the plan. At most ${MAX_ADDED_TASKS_PER_CHANGE} new tasks at a time; a change beyond the run's budget or your own access waits for a person. Do not add what your own task covers.`,
    jsonSchema: {
      type: "object",
      properties: {
        planVersion: { type: "string", description: "The version task_list showed." },
        reason: { type: "string", description: "What you found, in one or two sentences." },
        add: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              description: {
                type: "string",
                description: "Everything its worker needs; they see nothing of your turn.",
              },
              expectedOutput: { type: "string" },
              stage: { type: "string", description: "A stage of the plan, or a new short name." },
              dependsOn: refs("Task ids, or titles of tasks added here, it waits for."),
              blocks: refs("Ids of tasks not started that must wait for it."),
              access: { type: "string", enum: ["read", "write"] },
            },
            required: ["title", "description"],
          },
        },
        drop: refs("Ids of tasks not started that are no longer needed."),
      },
      required: ["planVersion", "reason"],
    },
  },
]

export interface SquadTaskToolDeps {
  /** Tell a member in its running turn. False when it has none, so nobody would read it. */
  tell(toId: string, text: string, taskId: string): Promise<boolean>
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

const STATE: Partial<Record<AgentTeamTask["status"], string>> = {
  in_progress: "running",
  review: "done, in review",
  completed: "done",
  failed: "failed",
}

/** One line per task, ids first, so a member can act on any of them. */
export function describePlan(desk: SquadPlanDesk, memberId: string): string {
  const name = nameOf(desk)
  const { used, limit } = desk.budget()
  const lines = desk
    .tasks()
    .filter((task) => task.status !== "cancelled")
    .map((task) => {
      const holder = holderOf(task)
      const unmet = isNotStarted(task) ? desk.unmetDependencies(task) : []
      const { offer } = task
      return [
        `[${task.id}] ${task.title}`,
        STATE[task.status] ?? "open",
        ...(holder ? [holder === memberId ? "yours" : name(holder)] : []),
        ...(unmet.length > 0 ? [`waits for ${unmet.join(", ")}`] : []),
        ...(offer
          ? [
              offer.toId === memberId
                ? `offered to you by ${name(offer.fromId)}`
                : `offered to ${name(offer.toId)}`,
            ]
          : []),
      ].join(" · ")
    })
  return [
    `Plan ${desk.planVersion()} · ${used} of ${limit} tokens used`,
    ...lines,
    `Members: ${desk
      .members()
      .map((member) => `${member.name} [${member.id}]`)
      .join(", ")}`,
  ].join("\n")
}

const nameOf = (desk: SquadPlanDesk) => {
  const names = new Map(desk.members().map((member) => [member.id, member.name]))
  return (id: string) => names.get(id) ?? id
}

function refused(move: Extract<TaskMove, { ok: false }>, name: (id: string) => string): string {
  switch (move.reason) {
    case "not_found":
      return "Error: no such task in this run. Read task_list."
    case "already_started":
      return "Error: it already started or ended."
    case "held_by_other":
      return `Error: ${name(move.holderId ?? "")} holds it. Ask them to hand it over.`
    case "holds_another":
      return `Error: you already hold ${move.taskId}, which has not started. Hand that over first.`
    case "not_holder":
      return move.holderId
        ? `Error: ${name(move.holderId)} holds it, not you.`
        : "Error: you do not hold it. Claim it first."
    case "no_offer":
      return "Error: nobody is offering you this task now."
  }
}

const LIMITS: Record<SquadPlanLimit, string> = {
  budget: "the run's token budget",
  write_access: "your read-only access",
}

export async function runSquadTaskTool(
  tool: SquadTaskToolName,
  args: Record<string, unknown>,
  member: DeskMember,
  desk: SquadPlanDesk,
  deps: SquadTaskToolDeps
): Promise<string> {
  if (tool === "task_list") return describePlan(desk, member.id)
  if (tool === "task_change_plan") return changePlan(args, member, desk)

  const id = text(args.taskId)
  if (!id) return `Error: ${tool} requires a \`taskId\`.`
  const name = nameOf(desk)
  const title = () => desk.tasks().find((task) => task.id === id)?.title ?? id

  if (tool === "task_claim") {
    const move = desk.move(id, (tasks) => claimTask(tasks, id, member.id))
    return move.ok
      ? `"${title()}" is yours. Finish your current task; it starts after.`
      : refused(move, name)
  }

  if (tool === "task_answer_handover") {
    if (typeof args.accept !== "boolean") return `Error: ${tool} requires \`accept\`.`
    const accept = args.accept
    const move = desk.move(id, (tasks) =>
      answerOffer(tasks, { taskId: id, memberId: member.id, accept })
    )
    if (!move.ok) return refused(move, name)
    return accept
      ? `"${title()}" is yours. Finish your current task; it starts after.`
      : `Declined. "${title()}" stays with its holder.`
  }

  const to = text(args.to)
  if (!to) {
    const move = desk.move(id, (tasks) => releaseTask(tasks, id, member.id))
    return move.ok ? `"${title()}" is open for anyone.` : refused(move, name)
  }
  const others = desk.members().filter((other) => other.id !== member.id)
  const receiver =
    others.find((other) => other.id === to) ?? others.find((other) => other.name === to)
  if (!receiver) return `Error: no other member is called "${to}".`
  const move = desk.move(id, (tasks) =>
    offerTask(tasks, { taskId: id, fromId: member.id, toId: receiver.id })
  )
  if (!move.ok) return refused(move, name)
  const note = text(args.note)
  const told = await deps.tell(
    receiver.id,
    `${member.name} offers you the task "${title()}" [${id}]${note ? `: ${note}` : "."}\nAnswer with task_answer_handover.`,
    id
  )
  if (told) return `Offered to ${receiver.name}. It stays yours unless they accept.`
  // Nobody would answer: take the offer back, unless something moved it since.
  desk.move(id, (tasks) => {
    const offer = tasks.find((task) => task.id === id)?.offer
    return offer?.fromId === member.id && offer.toId === receiver.id
      ? { ok: true, patch: { offer: undefined } }
      : { ok: false, reason: "no_offer" }
  })
  return `Error: ${receiver.name} is not working now, so nobody would answer. Keep it, or hand it over without \`to\` for anyone to take.`
}

async function changePlan(
  args: Record<string, unknown>,
  member: DeskMember,
  desk: SquadPlanDesk
): Promise<string> {
  const answer = await desk.propose(args, member)
  const beyond = "beyond" in answer ? answer.beyond.map((limit) => LIMITS[limit]).join(" and ") : ""
  switch (answer.status) {
    case "applied":
      return [
        `Done. Plan ${desk.planVersion()}`,
        ...answer.added.map((task) => `added [${task.id}] ${task.title}`),
        ...answer.dropped.map((title) => `dropped ${title}`),
      ].join(" · ")
    case "waiting":
      return `A person decides: it goes beyond ${beyond}. Go on with your task and do not ask again.`
    case "declined":
      return `Error: not applied. It goes beyond ${beyond}, and nobody can approve that in this run.`
    case "refused":
      return `Error: not applied: ${answer.issues.join("; ")}.\n${describePlan(desk, member.id)}`
  }
}
