/**
 * Builds the coordinator's per-turn project status digest for system prompts.
 *
 * Summarizes active coordinator preferences, workspace roots, thread counts
 * by board state, and recent unresolved threads from live session rows.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { PrDerivedStatus } from "@/lib/github/pr-observe/types"
import { truncateLine } from "@/lib/fleet/format"
import { primaryRootOf } from "@/lib/workspace/roots"
import { resolveCoordinatorConfig } from "./config"
import type { ExternalRuntimeOption } from "./host-adapter"
import { formatRuntimeRefLabel, listAvailableThreadRuntimes } from "./runtime-choice"
import { deriveThreadState, type ThreadBoardState } from "./thread-state"

/** Maximum number of recent unresolved threads included in a coordinator digest. */
export const DIGEST_MAX_THREADS = 12
export const DIGEST_SUMMARY_MAX_CHARS = 400
export const DIGEST_MAX_CHARS = 6_000

function preferenceLines(project: Pick<Project, "coordinator">): string[] {
  const { preferences, threadExecution } = resolveCoordinatorConfig(project)
  return [
    `- Threads run in: ${threadExecution === "auto" ? "their own worktree when the root is a git repository" : threadExecution}`,
    `- Propose before starting: ${preferences.proposeBeforeStart ? "yes — use propose_threads" : "no"}`,
    `- Max concurrent threads: ${preferences.maxConcurrentThreads ?? "no limit set"}`,
    `- Daily thread limit: ${preferences.dailyThreadCap}`,
    `- Coordinator report wakes per hour: ${preferences.maxReportWakesPerHour}`,
    `- Auto-fix pull requests: ${preferences.autoFixPr ? "on" : "off"}`,
  ]
}

/**
 * Available runtimes, surfaced only when at least one external CLI harness is
 * enabled so the coordinator knows which `runtime` ids it can pass to
 * `spawn_thread` or `propose_threads`.
 */
function runtimeLines(externals: readonly ExternalRuntimeOption[]): string[] {
  if (externals.length === 0) return []
  const runtimes = listAvailableThreadRuntimes(externals)
  return [
    "",
    "Runtimes (pass runtime to spawn_thread to pick a specific engine):",
    ...runtimes.map((entry) => `- ${entry.key}: ${entry.label}`),
  ]
}

/**
 * The workspace's roots, when there is a choice to make: `spawn_thread` takes a
 * `root_id`, and the coordinator can only name one it has been shown.
 */
function rootLines(project: Partial<Pick<Project, "roots">>): string[] {
  const roots = project.roots ?? []
  if (roots.length < 2) return []
  const primary = primaryRootOf(project)
  return [
    "",
    "Roots (pass root_id to spawn_thread for work outside the primary):",
    ...roots.map(
      (root) =>
        `- ${root.id}: ${root.label?.trim() || root.path}${root.id === primary?.id ? " (primary)" : ""}`
    ),
  ]
}

/** Live thread record and runtime state passed into {@link buildCoordinatorContextSection}. */
export interface DigestThreadInput {
  thread: ChatSession
  status: ChatStatus
  pendingApprovals: number
  pr?: PrDerivedStatus
}

/** Render the per-turn coordinator status digest containing preferences and recent threads. */
export function buildCoordinatorContextSection(
  project: Pick<Project, "coordinator"> & Partial<Pick<Project, "roots">>,
  threads: readonly DigestThreadInput[],
  now: number,
  externals: readonly ExternalRuntimeOption[] = []
): string {
  const states = threads.map((input) => ({
    ...input,
    state: deriveThreadState({
      thread: input.thread,
      status: input.status,
      pendingApprovals: input.pendingApprovals,
      pr: input.pr,
      now,
    }),
  }))
  const counts = new Map<ThreadBoardState, number>()
  for (const { state } of states) counts.set(state, (counts.get(state) ?? 0) + 1)
  const countLine = [...counts.entries()].map(([state, n]) => `${state}: ${n}`).join(", ")

  const recent = states
    .filter(({ state }) => state !== "resolved")
    .sort((a, b) => b.thread.updatedAt - a.thread.updatedAt)
    .slice(0, DIGEST_MAX_THREADS)
    .map(({ thread, state, pr: prStatus }) => {
      const runtimeLabel =
        thread.runtimeRef?.kind === "external"
          ? formatRuntimeRefLabel(thread.runtimeRef, externals)
          : undefined
      const runtime = runtimeLabel ? ` · ${runtimeLabel}` : ""
      const branch = thread.executionContext?.branch
        ? ` · branch ${thread.executionContext.branch}`
        : ""
      const pr = thread.pullRequest?.url
        ? ` · PR ${thread.pullRequest.url}${prStatus ? ` (${prStatus})` : ""}`
        : ""
      const result = thread.attachedChild?.result?.summary
      const reportError = thread.projectThread?.lastReportError
      return [
        `- ${thread.title} (${thread.id}) — ${state}${runtime}${branch}${pr}`,
        ...(result ? [`  last result: ${truncateLine(result, DIGEST_SUMMARY_MAX_CHARS)}`] : []),
        ...(reportError ? [`  report delivery failed: ${truncateLine(reportError, 180)}`] : []),
      ].join("\n")
    })

  const body = [
    "## Project status",
    "Preferences:",
    ...preferenceLines(project),
    ...rootLines(project),
    ...runtimeLines(externals),
    "",
    threads.length === 0 ? "Threads: none yet." : `Threads (${countLine}):`,
    ...recent,
  ].join("\n")
  return body.length <= DIGEST_MAX_CHARS ? body : `${body.slice(0, DIGEST_MAX_CHARS - 1)}…`
}
