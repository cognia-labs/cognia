/**
 * The Bot runs executing in this process, by run id.
 *
 * Kept apart from `run.ts` because both sides of a run need it: the driver
 * registers an attempt here, and the step machinery it loads (`host-step.ts`)
 * reads the same attempt's signal. With the registry inside the driver those
 * two files imported each other.
 */

interface LiveBotRun {
  controller: AbortController
  installationId: string
}

const liveRuns = new Map<string, LiveBotRun>()

/** Register an attempt. The returned function removes it, unless a later attempt replaced it. */
export function registerLiveBotRun(
  runId: string,
  installationId: string,
  controller: AbortController
): () => void {
  liveRuns.set(runId, { controller, installationId })
  return () => {
    if (liveRuns.get(runId)?.controller === controller) liveRuns.delete(runId)
  }
}

export function getLiveBotRunSignal(runId: string): AbortSignal | undefined {
  return liveRuns.get(runId)?.controller.signal
}

/** Abort a running Bot run. Returns false when it is not running here. */
export function cancelLiveBotRun(runId: string): boolean {
  const live = liveRuns.get(runId)
  if (!live) return false
  live.controller.abort()
  return true
}

/** Abort every run of one installation that executes here. */
export function cancelLiveBotInstallation(installationId: string): void {
  for (const live of liveRuns.values()) {
    if (live.installationId === installationId) live.controller.abort()
  }
}

/** Test-only: drop every live registration. */
export function __resetLiveBotRunsForTesting(): void {
  liveRuns.clear()
}
