/**
 * Where a finished run's work actually landed.
 *
 * Executors have always recorded this. A `chat` / `agent` / `skill` run writes
 * `output.sessionId`, an external agent's run writes `output.agentSession` (a
 * conversation the agent keeps, not one of Cognia's), a `goal` run writes
 * `goalId` and `sessionId`, a `plan` run writes `planId`, a squad run writes
 * `teamId`, a workflow run writes `runId`. None of it was ever rendered: the run detail sheet showed the
 * output as a JSON blob, so a user whose scheduled agent had produced a whole
 * conversation overnight could see that it succeeded and had no way to reach
 * what it said.
 *
 * Pure on purpose. The derivation is the part worth pinning in a test, and
 * keeping navigation out of it means the sheet, the history list and anything
 * later can render the same answer differently.
 */

import { goalConsoleHref } from "@/lib/goal/console-prefs"

/** The conversation an external agent kept on its own side during a run. */
export interface RunAgentSession {
  agentId: string
  /** The agent's id for it. No Cognia conversation has this id. */
  sessionId: string
  /** Project directory of the run; absent when it ran on another filesystem. */
  cwd?: string
  projectId?: string
  /** The agent stopped to ask a person. An answer continues the same task. */
  waiting: boolean
  /** What the agent last said, its question included. */
  lastReply?: string
}

/** Where a run's product can be opened. */
export interface RunArtifactLink {
  /** Which surface owns it. Drives the label and the icon. */
  kind: "session" | "agent-session" | "goal" | "plan" | "squad" | "workflow-run"
  /** The owning record's id. */
  id: string
  /**
   * Route to open. A session has no route of its own (the chat pane is the
   * root), so it is `null` and the caller focuses the session instead.
   */
  href: string | null
  /** Set for `agent-session`: what reopening it needs. */
  agentSession?: RunAgentSession
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The external agent's conversation behind a run, when the run left one. */
export function runAgentSession(output: unknown): RunAgentSession | null {
  const source = readRecord(output)
  const session = readRecord(source?.agentSession)
  if (!source || !session) return null
  const agentId = readString(session, "agentId")
  const sessionId = readString(session, "sessionId")
  if (!agentId || !sessionId) return null
  const cwd = readString(session, "cwd")
  const projectId = readString(session, "projectId")
  const waiting = readRecord(source.waiting)
  const answer = readString(source, "finalResponse")
  const question = waiting && readString(waiting, "message")
  // An agent that also streams its question has it in the answer already.
  const lastReply = [answer, question && !answer?.includes(question) ? question : undefined]
    .filter(Boolean)
    .join("\n\n")
  return {
    agentId,
    sessionId,
    ...(cwd ? { cwd } : {}),
    ...(projectId ? { projectId } : {}),
    waiting: waiting !== undefined,
    ...(lastReply ? { lastReply } : {}),
  }
}

/**
 * Derive every reachable product of one run, most specific first.
 *
 * Order matters: a goal run carries BOTH `goalId` and the `sessionId` the loop
 * ran in, and the goal is the thing the user asked for. Listing the session
 * first would bury it.
 */
export function runArtifactLinks(output: unknown): RunArtifactLink[] {
  const source = readRecord(output)
  if (!source) return []
  const links: RunArtifactLink[] = []

  const goalId = readString(source, "goalId")
  // The console opens that goal in its inspector, not just the goal list.
  if (goalId) links.push({ kind: "goal", id: goalId, href: goalConsoleHref({ goalId }) })

  const planId = readString(source, "planId")
  if (planId) links.push({ kind: "plan", id: planId, href: "/agent-runs" })

  const teamId = readString(source, "teamId")
  if (teamId) links.push({ kind: "squad", id: teamId, href: "/squads" })

  const sessionId = readString(source, "sessionId")
  if (sessionId) links.push({ kind: "session", id: sessionId, href: null })

  const agentSession = runAgentSession(source)
  if (agentSession)
    links.push({ kind: "agent-session", id: agentSession.sessionId, href: null, agentSession })

  // Only when nothing more specific was found: a workflow run id is the least
  // useful of these on its own, and several executors carry a `runId` that
  // means something else entirely.
  if (links.length === 0) {
    const runId = readString(source, "runId")
    if (runId) links.push({ kind: "workflow-run", id: runId, href: "/workflows" })
  }

  return links
}
