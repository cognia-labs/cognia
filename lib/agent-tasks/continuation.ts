/**
 * What an attempt that goes on from an earlier one says to the agent
 * (ADR-0288 §4, §8). In the same conversation the agent still has everything
 * that was said, so it is told only what changed. In another one it is told
 * the task again, with what the earlier attempt handed back.
 */

import type { IssueActor, WorkContinuationKind } from "@cognia/plugin-contract/types/issues/index"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import { readAttemptResult } from "./attempt-result"

/** How much of an earlier result is repeated where its conversation is not at hand. */
const EARLIER_RESULT_MAX = 8_000

/** Who asked for it, as the agent is told. */
function whoAsked(by: Pick<IssueActor, "kind"> | undefined): string {
  return by?.kind === "agent" ? "The agent that gave you this task" : "A person"
}

function openingOf({ kind, by }: EarlierWork): string {
  switch (kind) {
    case "continue":
      return "This task was stopped before it was finished. Go on from where you stopped, without repeating what is already done."
    case "rework":
      return `${whoAsked(by)} reviewed your result and sent it back.`
    case "reopen":
      return "Your result was accepted earlier, and a person has opened the task again."
  }
}

const CLOSING: Readonly<Record<WorkContinuationKind, string>> = {
  continue: "When you are done, give the complete result.",
  rework: "Keep what was right, change what was asked, and give the complete new result.",
  reopen: "Keep what still holds, change what was asked, and give the complete new result.",
}

export interface EarlierWork {
  kind: WorkContinuationKind
  /** Default: a person. */
  by?: Pick<IssueActor, "kind">
  reason?: string
  /** What it handed back, for a conversation that does not have it. */
  result?: string
}

function reasonLine(work: EarlierWork): string[] {
  if (!work.reason) return []
  return [
    work.kind === "continue"
      ? `${whoAsked(work.by)} added:\n\n${work.reason}`
      : `What has to change:\n\n${work.reason}`,
  ]
}

/**
 * The rules of work in one window of the desktop (ADR-0290 §7). The host
 * refuses what leaves the window. That a step had its effect only the agent can
 * tell, by looking.
 */
function desktopRules(window: string | undefined, goesOn: boolean): string[] {
  return [
    [
      `You may use one window of the desktop${window ? `: ${JSON.stringify(window)}` : ""}. list_apps shows its application, and get_app_state reads it. Everything outside it is refused, also a dialog or another window of the same application. If the task needs one, say so and stop.`,
      "Look at the window again after every step, and go on only when the step had its effect. When it had none, find out why before you try again, and never repeat a step that may have worked, such as sending or buying something.",
      "In your result, say what you saw at the end that shows the task is done. When you did not see it, say that instead.",
    ].join(" "),
    ...(goesOn
      ? [
          "The user may have worked in the window since. What you know about it is out of date: read it again first, see which steps are already done, and only then go on.",
        ]
      : []),
  ]
}

/** What an attempt sends: the task, or what to do next when it goes on from another one. */
export function attemptPrompt(input: {
  /** What the task says. */
  prompt: string
  attempt: Pick<AgentTaskAttempt, "id" | "continues">
  /** The attempt it goes on from. */
  from?: AgentTaskAttempt
  task?: Pick<AgentTask, "comments">
  /** The conversation of `from` is still there and this attempt runs in it. */
  sameConversation: boolean
  /** The task works in a window of the desktop. */
  desktop?: {
    /** Its name, when the model may read it. */
    window?: string
  }
}): string {
  const { prompt, attempt, from } = input
  const earlier = earlierWorkOf(attempt, from)
  const instructions = [
    // Nothing was sent before, so there is nothing to go on from: only do it.
    ...(!earlier && attempt.continues?.reason ? [attempt.continues.reason] : []),
    ...attemptInstructions(input.task, attempt.id),
  ]
  const also = instructions.length > 0 ? [`Also do this:\n\n${instructions.join("\n\n")}`] : []
  const rules = input.desktop ? desktopRules(input.desktop.window, earlier !== undefined) : []
  if (!earlier) return [prompt, ...also, ...rules].join("\n\n")
  if (!input.sameConversation) return [prompt, workBrief(earlier), ...also, ...rules].join("\n\n")
  return [
    openingOf(earlier),
    ...reasonLine(earlier),
    ...also,
    ...rules,
    CLOSING[earlier.kind],
  ].join("\n\n")
}

/** What work that starts over has to know about the work before it. */
export function workBrief(earlier: EarlierWork): string {
  const result = earlier.result?.trim()
  return [
    earlier.kind === "continue"
      ? "An earlier run of this task stopped before it was finished."
      : earlier.kind === "rework"
        ? `${whoAsked(earlier.by)} reviewed the result of an earlier run of this task and sent it back.`
        : "The result of an earlier run of this task was accepted, and a person has opened it again.",
    ...reasonLine(earlier),
    ...(result
      ? [
          `What that run handed back:\n\n${
            result.length > EARLIER_RESULT_MAX ? `${result.slice(0, EARLIER_RESULT_MAX)}…` : result
          }`,
        ]
      : []),
    CLOSING[earlier.kind],
  ].join("\n\n")
}

/** The instructions an attempt took over when it began, in the order they were given. */
function attemptInstructions(
  task: Pick<AgentTask, "comments"> | undefined,
  attemptId: string
): string[] {
  return (task?.comments ?? [])
    .filter((comment) => comment.sentTo === "next" && comment.attemptId === attemptId)
    .map((comment) => comment.text)
}

/** The work `attempt` goes on from, or nothing when that attempt sent no agent anything. */
function earlierWorkOf(
  attempt: Pick<AgentTaskAttempt, "continues">,
  from: AgentTaskAttempt | undefined
): EarlierWork | undefined {
  if (!attempt.continues || !from || from.unsent) return undefined
  const { kind, by, reason } = attempt.continues
  const result = readAttemptResult(from.result).text
  return { kind, by, ...(reason ? { reason } : {}), ...(result ? { result } : {}) }
}
