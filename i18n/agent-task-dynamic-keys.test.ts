/**
 * Every message key the task board and the result panel build at run time, in
 * both locales. `pnpm lint:i18n` sees literal keys only, so a new refusal or
 * status without its message would show its raw name to the person.
 */

import enMessages from "./messages/en.json"
import zhMessages from "./messages/zh-CN.json"

import type { ResultAction } from "@/components/agent/result-panel"
import type { AttemptEnding } from "@/lib/agent-tasks/attempt-result"
import type { AgentTaskGesture, AgentTaskGestureDenial } from "@/lib/agent-tasks/dispatch"
import type { AgentTaskMoveDenial } from "@/lib/agent-tasks/state-machine"
import type { AcceptedResultWait } from "@/lib/issues/result-verdict"
import type { IssueWorkDenial } from "@/lib/issues/verdict"
import type { AgentTaskWriteVerb } from "@/lib/skills/built-in/_shared/agent-task-tools"
import type {
  AgentTaskApprovalPolicy,
  AgentTaskAttemptStatus,
  AgentTaskPriority,
  AgentTaskStatus,
  AttemptReview,
} from "@/types/agent/agent-task"
import type {
  ResultVerdictOutcome,
  WorkContinuationKind,
} from "@cognia/plugin-contract/types/issues/index"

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
    "assignee-changed": true,
    "delivery-owned": true,
    "desktop-busy": true,
    "did-not-start": true,
    "ended-first": true,
    expired: true,
    failed: true,
    "host-changed": true,
    "issue-owned": true,
    "issue-refused": true,
    "no-running-attempt": true,
    "not-delivered": true,
    "not-startable": true,
    "not-started": true,
    offline: true,
    "permission-denied": true,
    "person-required": true,
    "reason-required": true,
    "schedule-refused": true,
    "start-refused": true,
    "still-running": true,
    "task-not-found": true,
    "transition-denied": true,
    unanswered: true,
    "window-gone": true,
  }),
  ...keys<AgentTaskGesture["kind"] | "startQueued" | "message" | "next">("agentTaskBoard.sent", {
    start: true,
    startQueued: true,
    move: true,
    comment: true,
    message: true,
    next: true,
    continue: true,
    judge: true,
  }),
  ...keys<WorkContinuationKind>("agentTaskBoard.next", {
    continue: true,
    rework: true,
    reopen: true,
  }),
  ...keys<AttemptEnding>("agentTaskBoard.attemptError", {
    deliveryUncertain: true,
    interrupted: true,
    resultNotSaved: true,
    stopUnconfirmed: true,
    timedOut: true,
    turnIncomplete: true,
  }),
  ...["option", "placeholder", "hint", "submit"].flatMap((part) =>
    ["note", "agent", "next"].map((purpose) => `agentTaskBoard.message.${purpose}.${part}`)
  ),
  ...["agent", "waiting", "taken"].map((state) => `agentTaskBoard.message.state.${state}`),
  ...keys<ResultAction>("resultVerdict.action", {
    accept: true,
    rework: true,
    end: true,
    continue: true,
    reopen: true,
  }),
  ...["label", "hint", "confirm"].flatMap((part) =>
    ["rework", "end", "continue", "reopen"].map((action) => `resultVerdict.write.${action}.${part}`)
  ),
  ...keys<WorkContinuationKind | "newConversation">("resultVerdict.continues", {
    continue: true,
    rework: true,
    reopen: true,
    newConversation: true,
  }),
  ...keys<IssueWorkDenial | "not-started">("resultVerdict.refused", {
    "assignee-changed": true,
    "delivery-owned": true,
    expired: true,
    "not-found": true,
    "not-started": true,
    "person-required": true,
    "reason-required": true,
  }),
  ...keys<AttemptReview["reasons"][number]>("resultVerdict.why.reason", {
    always: true,
    "check-failed": true,
    delivery: true,
    "desktop-used": true,
    "files-changed": true,
    issue: true,
    never: true,
    "no-record": true,
    "no-risk": true,
    "sent-outside": true,
    unfinished: true,
  }),
  ...keys<AcceptedResultWait>("resultVerdict.wait", {
    merge: true,
    "merge-unknown": true,
    "pull-request-closed": true,
    "sub-issues": true,
  }),
  ...keys<ResultVerdictOutcome>("resultVerdict.decided", {
    accepted: true,
    rework: true,
    ended: true,
  }),
  "resultVerdict.decided.reworkByAssistant",
  "resultVerdict.decided.reworkConfirmed",
  ...keys<AgentTaskWriteVerb | "giveUp">("agentTaskBoard.assistantRequest.verb", {
    stop: true,
    giveUp: true,
    steer: true,
    retry: true,
    rework: true,
  }),
  ...keys<AgentTaskWriteVerb | "giveUp" | "steerNext">("agentTaskBoard.assistantRequest.effect", {
    stop: true,
    giveUp: true,
    steer: true,
    steerNext: true,
    retry: true,
    rework: true,
  }),
  ...keys<Exclude<AgentTaskWriteVerb, "stop">>("agentTaskBoard.assistantRequest.text", {
    steer: true,
    retry: true,
    rework: true,
  }),
  ...keys<Exclude<ResultVerdictOutcome, "rework">>("resultVerdict.judged", {
    accepted: true,
    ended: true,
  }),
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
