/**
 * Every message key the task board and the result panel build at run time, in
 * both locales. `pnpm lint:i18n` sees literal keys only, so a new refusal or
 * status without its message would show its raw name to the person.
 */

import enMessages from "./messages/en.json"
import zhMessages from "./messages/zh-CN.json"

import type { AgentTaskGesture, AgentTaskGestureDenial } from "@/lib/agent-tasks/dispatch"
import type { AgentTaskMoveDenial } from "@/lib/agent-tasks/state-machine"
import type { AcceptedResultWait } from "@/lib/issues/result-verdict"
import type { JudgeResultDenial } from "@/lib/issues/verdict"
import type {
  AgentTaskApprovalPolicy,
  AgentTaskAttemptStatus,
  AgentTaskPriority,
  AgentTaskStatus,
} from "@/types/agent/agent-task"
import type { ResultVerdictOutcome } from "@cognia/plugin-contract/types/issues/index"

/** A member missing from the map is a type error. */
const keys = <K extends string>(prefix: string, members: Record<K, true>) =>
  Object.keys(members).map((member) => `${prefix}.${member}`)

const KEYS = [
  ...keys<AgentTaskStatus>("agentTaskBoard.status", {
    pending: true,
    blocked: true,
    in_progress: true,
    review: true,
    paused: true,
    completed: true,
    failed: true,
    cancelled: true,
  }),
  ...keys<AgentTaskAttemptStatus>("agentTaskBoard.attemptStatus", {
    queued: true,
    running: true,
    paused: true,
    review: true,
    completed: true,
    failed: true,
    cancelled: true,
    interrupted: true,
  }),
  ...keys<AgentTaskPriority>("agentTaskBoard.priority", {
    low: true,
    normal: true,
    high: true,
    critical: true,
  }),
  ...keys<AgentTaskApprovalPolicy>("agentTaskBoard.approval", {
    auto: true,
    "on-risk": true,
    manual: true,
  }),
  ...keys<AgentTaskMoveDenial>("agentTaskBoard.denied", {
    "dependency-owned": true,
    "illegal-transition": true,
    "runtime-owned": true,
    "verdict-required": true,
  }),
  // A refused move has words of its own, above.
  ...keys<Exclude<AgentTaskGestureDenial, AgentTaskMoveDenial>>("agentTaskBoard.refused", {
    consent: true,
    "delivery-owned": true,
    "did-not-start": true,
    "ended-first": true,
    expired: true,
    failed: true,
    "host-changed": true,
    "issue-owned": true,
    "not-startable": true,
    offline: true,
    "permission-denied": true,
    "person-required": true,
    "reason-required": true,
    "schedule-refused": true,
    "start-refused": true,
    "task-not-found": true,
    "transition-denied": true,
    unanswered: true,
  }),
  ...keys<AgentTaskGesture["kind"] | "startQueued">("agentTaskBoard.sent", {
    start: true,
    startQueued: true,
    move: true,
    comment: true,
    judge: true,
  }),
  ...keys<JudgeResultDenial>("resultVerdict.refused", {
    "delivery-owned": true,
    expired: true,
    "not-found": true,
    "person-required": true,
    "reason-required": true,
  }),
  ...keys<AcceptedResultWait>("resultVerdict.wait", {
    merge: true,
    "merge-unknown": true,
    "pull-request-closed": true,
    "sub-issues": true,
  }),
  ...["decided", "judged"].flatMap((family) =>
    keys<ResultVerdictOutcome>(`resultVerdict.${family}`, { accepted: true, ended: true })
  ),
]

const lookup = (messages: unknown, path: string) =>
  path
    .split(".")
    .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], messages)

it.each([
  ["en", enMessages],
  ["zh-CN", zhMessages],
])("has a message for each of them in %s", (_locale, messages) => {
  expect(KEYS.filter((key) => typeof lookup(messages, key) !== "string")).toEqual([])
})
