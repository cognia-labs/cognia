/**
 * What a task asks before an automatic start takes a workspace or reaches a
 * model (ADR-0288 §16): is there a new commit, is there an issue to work on.
 *
 * Three answers, not two. "Nothing changed" and "could not tell" both skip the
 * start, but a repository that cannot be read must never look like one where
 * nothing happened, so each has its own recorded reason. Everything read here
 * is on this device; nothing is fetched.
 */

import { loggers } from "@cognia/logging"

import type {
  ScheduledTask,
  TaskExecutionTerminalReason,
  TaskRunCondition,
} from "@/types/scheduler"

import { taskWorkspaceIds } from "./archived-workspace-gate"

const log = loggers.scheduler

/** How long one condition may take to read before the start is not decided. */
export const CONDITION_TIMEOUT_MS = 10_000

/** Undecided starts in a row after which the person is told. */
export const UNDECIDED_CHECKS_BEFORE_NOTICE = 3

const CONDITION_SKIP_REASONS = [
  "no-new-commits",
  "no-matching-issues",
  "condition-unknown",
  "condition-timeout",
] as const satisfies readonly TaskExecutionTerminalReason[]
export type ConditionSkipReason = (typeof CONDITION_SKIP_REASONS)[number]

export function isConditionSkip(reason: string | undefined): reason is ConditionSkipReason {
  return (CONDITION_SKIP_REASONS as readonly (string | undefined)[]).includes(reason)
}

/** Whether the start was skipped because its conditions could not be read. */
export function isUndecided(reason: ConditionSkipReason | undefined): boolean {
  return reason === "condition-unknown" || reason === "condition-timeout"
}

/** The state with its count of unreadable checks started again. */
export function omitUndecided(
  state: ScheduledTask["conditionState"]
): ScheduledTask["conditionState"] {
  if (!state?.undecided) return state
  return state.seenCommit ? { seenCommit: state.seenCommit } : undefined
}

export interface RunConditionCheck {
  /** Why the start is skipped. Absent when every condition holds. */
  skip?: { reason: ConditionSkipReason; message: string }
  /** The workspace's newest commit, when a condition read it. */
  observedCommit?: string
}

export interface RunConditionReaders {
  workspaceOf: (task: ScheduledTask) => Promise<string | undefined>
  newCommits: (projectId: string, seen: string | undefined) => Promise<NewCommitsReading>
  matchingIssues: (
    projectId: string,
    condition: Extract<TaskRunCondition, { kind: "matching-issues" }>
  ) => Promise<boolean>
}

export interface NewCommitsReading {
  /** The branch's newest commit. Absent on a branch that has none yet. */
  head?: string
  fresh: boolean
}

const defaultReaders: RunConditionReaders = {
  workspaceOf: async (task) => (await taskWorkspaceIds(task))[0],
  newCommits: async (projectId, seen) =>
    (await import("./new-commits")).readNewCommits(projectId, seen),
  matchingIssues: async (projectId, condition) =>
    (await (await import("./executor-owners")).loadIssueConditionReader())(projectId, condition),
}

class ConditionTimeout extends Error {}

async function withinTime<T>(reading: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reading,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ConditionTimeout(`no answer within ${Math.round(timeoutMs / 1000)}s`)),
          timeoutMs
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const QUESTIONS: Record<TaskRunCondition["kind"], string> = {
  "new-commits": "whether the workspace has new commits",
  "matching-issues": "whether an issue matches the view",
}

type Skip = NonNullable<RunConditionCheck["skip"]>

/**
 * Read the task's conditions. One that does not hold settles it, whatever the
 * others say; one that could not be read skips the start only when no other
 * already said no.
 *
 * `asked: false` is a start that goes ahead regardless (a person's, a
 * backfill, a retry). It still reads the newest commit, because a run that
 * succeeds is one more that saw it.
 */
export async function checkRunConditions(
  task: ScheduledTask,
  {
    asked = true,
    readers = defaultReaders,
    timeoutMs = CONDITION_TIMEOUT_MS,
  }: { asked?: boolean; readers?: RunConditionReaders; timeoutMs?: number } = {}
): Promise<RunConditionCheck> {
  const conditions = (task.config.conditions ?? []).filter(
    ({ kind }) => asked || kind === "new-commits"
  )
  if (conditions.length === 0) return {}
  let observedCommit: string | undefined
  const workspace = async () => {
    const id = await readers.workspaceOf(task)
    if (!id) throw new Error("the task names no workspace")
    return id
  }
  const read = async (condition: TaskRunCondition): Promise<Skip | undefined> => {
    try {
      if (condition.kind === "new-commits") {
        const { head, fresh } = await withinTime(
          workspace().then((id) => readers.newCommits(id, task.conditionState?.seenCommit)),
          timeoutMs
        )
        observedCommit = head
        return fresh
          ? undefined
          : {
              reason: "no-new-commits",
              message: head
                ? `Skipped: no commit is newer than ${head.slice(0, 7)}, which the last successful run saw`
                : "Skipped: the workspace's branch has no commit yet",
            }
      }
      const matched = workspace().then((id) => readers.matchingIssues(id, condition))
      return (await withinTime(matched, timeoutMs))
        ? undefined
        : { reason: "no-matching-issues", message: "Skipped: no open issue matches the view" }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      log.warn(`Could not read a run condition of ${task.name}`, { kind: condition.kind, why })
      return {
        reason: error instanceof ConditionTimeout ? "condition-timeout" : "condition-unknown",
        message: `Skipped: could not tell ${QUESTIONS[condition.kind]} (${why})`,
      }
    }
  }
  const answers = (await Promise.all(conditions.map(read))).filter((skip) => skip !== undefined)
  const skip = asked
    ? (answers.find(({ reason }) => !isUndecided(reason)) ?? answers[0])
    : undefined
  return {
    ...(skip ? { skip } : {}),
    ...(observedCommit ? { observedCommit } : {}),
  }
}
