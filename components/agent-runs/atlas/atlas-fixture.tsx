/** One finished-in-part run, and the props every view takes for it, for the atlas's own tests. */

import { useState, type ReactNode } from "react"
import type { CollaborationTask } from "@cognia/agent-orchestration/collaboration-events"

import { atlasFrame, buildAtlas, type AtlasApproval } from "@/lib/execution/atlas/model"
import type {
  RunCollaborationEvent,
  RunCollaborationSource,
} from "@/lib/execution/run-collaboration-source"
import type { AtlasViewProps } from "./atlas-view"
import { useAtlasText } from "./use-atlas-text"

const START = Date.UTC(2026, 11, 23, 9, 0, 0)
/** So many minutes into the run. */
export const minute = (value: number) => START + value * 60_000

const TASKS: CollaborationTask[] = [
  {
    id: "t1",
    title: "Reproduce the blank page",
    stage: "Reproduce",
    dependencies: [],
    assignedTo: "qa",
    status: "pending",
    order: 0,
  },
  {
    id: "t2",
    title: "Fix the font loading",
    stage: "Fix",
    dependencies: ["t1"],
    assignedTo: "fe",
    status: "pending",
    order: 1,
  },
  {
    id: "t3",
    title: "Run the export samples",
    stage: "Verify",
    dependencies: ["t2"],
    status: "pending",
    order: 2,
  },
]

type Draft = RunCollaborationEvent extends infer E
  ? E extends RunCollaborationEvent
    ? Omit<E, "sequence">
    : never
  : never

const DRAFTS: Draft[] = [
  {
    kind: "plan_recorded",
    at: minute(0),
    payload: {
      reason: "started",
      tasks: TASKS,
      members: [
        { id: "lead", name: "Lead", role: "lead" },
        { id: "qa", name: "Tester", role: "teammate" },
        { id: "fe", name: "Front end", role: "teammate" },
        { id: "rd", name: "Renderer", role: "teammate" },
      ],
    },
  },
  { kind: "attempt", at: minute(1), attemptId: "a1", phase: "started" },
  { kind: "attempt", at: minute(3), attemptId: "a1", phase: "failed", error: "No sample" },
  { kind: "attempt", at: minute(4), attemptId: "a1", phase: "started" },
  { kind: "attempt", at: minute(6), attemptId: "a1", phase: "completed", tokens: 2_100 },
  {
    kind: "task_changed",
    at: minute(6),
    payload: { change: "updated", task: { ...TASKS[0], status: "completed" }, fields: ["status"] },
  },
  {
    kind: "peer_message",
    at: minute(7),
    payload: {
      messageId: "m1",
      fromId: "qa",
      toId: "fe",
      messageType: "direct",
      taskId: "t2",
      text: "The sample is attached",
    },
  },
  {
    kind: "peer_message_delivered",
    at: minute(7),
    payload: {
      messageId: "m1",
      outcome: "delivered",
      receipts: [{ id: "r1", toId: "fe", status: "delivered" }],
    },
  },
  {
    kind: "task_changed",
    at: minute(8),
    payload: {
      change: "updated",
      task: { ...TASKS[1], assignedTo: "rd", status: "in_progress" },
      fields: ["assignedTo", "status"],
    },
  },
  { kind: "attempt", at: minute(8), attemptId: "a2", phase: "started" },
]

const attempt = (id: string, taskId: string, memberId: string) => ({
  id,
  taskId,
  memberId,
  status: "running" as const,
  attempt: 1,
  tokens: 0,
  createdAt: START,
})

export function atlasSourceFixture(
  patch: Partial<RunCollaborationSource> = {}
): RunCollaborationSource {
  return {
    run: {
      id: "run-1",
      teamId: "team-1",
      objective: "Fix the blank page in the PDF export",
      status: "running",
      tokens: 2_100,
      maxTokens: 20_000,
      createdAt: START,
      startedAt: START,
      updatedAt: minute(8),
    },
    events: DRAFTS.map((draft, index) => ({
      ...draft,
      sequence: index + 1,
    })) as RunCollaborationEvent[],
    cursor: DRAFTS.length,
    complete: true,
    attempts: [
      { ...attempt("a1", "t1", "qa"), status: "completed", tokens: 2_100, attempt: 2 },
      { ...attempt("a2", "t2", "rd"), runtime: "builtin" },
    ],
    instructions: [],
    materials: [
      {
        id: "e1",
        taskId: "t1",
        attemptId: "a1",
        kind: "outcome",
        title: "Smallest sample",
        hasContent: true,
        createdAt: minute(6),
      },
      {
        id: "e2",
        taskId: "t1",
        kind: "pull_request",
        title: "Sample file",
        url: "https://example.com/pull/1",
        hasContent: false,
        createdAt: minute(6),
      },
    ],
    omittedMaterials: 0,
    docks: [
      {
        id: "upstream:bot",
        side: "upstream",
        link: "started",
        name: "Triage",
        kind: "bot",
        status: "completed",
        at: START,
        runId: "bot-run",
      },
      {
        id: "m9",
        side: "downstream",
        link: "request",
        name: "Reviewer",
        kind: "bot",
        subject: "Check the patch",
        status: "awaiting_approval",
        at: minute(8),
      },
    ],
    chain: { runs: 2, tokens: 3_300, costUsd: 0.12, partial: true },
    ...patch,
  }
}

export const atlasApprovalFixture: AtlasApproval = {
  id: "ask-1",
  type: "team_recovery",
  title: "team_recovery",
  status: "pending",
  childRunId: "a2",
  createdAt: minute(9),
}

/** A view on its own, with the run as it stood at `at` (absent: the present). */
export function WithAtlas({
  source = atlasSourceFixture(),
  approvals,
  at,
  children,
}: {
  source?: RunCollaborationSource
  approvals?: readonly AtlasApproval[]
  at?: number
  children: (props: Pick<AtlasViewProps, "atlas" | "frame" | "text" | "showTokens">) => ReactNode
}) {
  const [atlas] = useState(() => buildAtlas({ source, approvals }))
  const [frame] = useState(() => atlasFrame(atlas, at))
  const text = useAtlasText(atlas, frame)
  return children({ atlas, frame, text, showTokens: false })
}
