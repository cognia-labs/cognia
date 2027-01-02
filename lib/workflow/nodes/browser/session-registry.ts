/**
 * Run-scoped remote browser sessions.
 *
 * Modelled on `lib/terminal/headless-session-registry.ts`, which the
 * orchestrator already tears down in `releaseRunResources`. A browser family
 * is inherently multi-step over one page (open, snapshot, act, waitFor), so
 * the session has to outlive a step and die with the run.
 *
 * Deliberately NOT the remote-step broker. That is one-shot request/response
 * with no session affinity, and its only responder is a five-entry map of
 * Capacitor facades on a phone, which has no browser runtime to offer.
 */

import { loggers } from "@cognia/logging"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { transport } from "@/lib/tauri"
import {
  getActiveRemoteTransport,
  onBeforeRemoteTransportChange,
  retainRemoteTransport,
} from "@/lib/tauri/transport-routing"
import { createInteractiveApprovalScope } from "@/lib/tauri/interactive-approval"
import { REMOTE_BROWSER_APPROVAL_OPERATIONS } from "@/lib/browser/remote-chromium-engine"
import type { BrowserEngine } from "@/lib/browser/agent-engine"

export interface RunBrowserSession {
  /** Which backend backs this run-scoped session (defaults to `"remote-chromium"`). */
  backend?: "local-chromium" | "remote-chromium"
  /** The remote runtime's session id, for `browser_session_close`. */
  browserSessionId?: string
  /** The shared local-Chromium owner id, for `releaseOwner`. */
  localOwner?: string
  /** The commands this Host offers the caller. Absent when it did not say. */
  operations?: readonly string[]
  engine: BrowserEngine
  /** The connected website whose own profile this is. Absent for the run's general browser. */
  siteId?: string
  /** False once a website's browser closed under the run, because it was paused or removed. */
  isOpen?: () => boolean
  /** Gives a website's browser back. */
  release?: () => Promise<void>
}

/** A run's general browser, and one per connected website it opened. */
interface RunBrowsers {
  sessions: Map<string, RunBrowserSession>
  /** The one the run's steps act on: that of the last page opened. */
  current: RunBrowserSession
}

const GENERAL = ""
const byRun = new Map<string, RunBrowsers>()
const closing = new Map<string, Promise<void>>()
const detachOnSwitch = new Map<string, () => void>()
const primedRuns = new Set<string>()
const approvals = new Map<string, ReturnType<typeof createInteractiveApprovalScope>>()

export function requiresBrowserDeviceApproval() {
  return getActiveRemoteTransport() !== null || getRuntimeSnapshot().target?.kind === "companion"
}

/** Called once at preflight, only a foreground manual run may request consent. */
export async function prepareRunBrowserApproval(runId: string, interactive: boolean) {
  if (!requiresBrowserDeviceApproval()) return
  if (!interactive)
    throw new Error(
      "This paired browser needs approval. Start a manual run on this device, or run the workflow on its Host."
    )
  const approval = createInteractiveApprovalScope(REMOTE_BROWSER_APPROVAL_OPERATIONS)
  await approval.authorize()
  approvals.set(runId, approval)
}
export function getRunBrowserApproval(runId: string) {
  return approvals.get(runId)
}

export function isRunBrowserGrantsPrimed(runId: string): boolean {
  return primedRuns.has(runId)
}

export function markRunBrowserGrantsPrimed(runId: string): void {
  primedRuns.add(runId)
}

export function clearPrimedBrowserRuns(): void {
  primedRuns.clear()
}

/** The browser the run's steps act on. */
export function getRunBrowserSession(runId: string): RunBrowserSession | undefined {
  return byRun.get(runId)?.current
}

/** Go on in the run's general browser, or in the one of website `siteId`, if it has that. */
export function switchRunBrowserSession(
  runId: string,
  siteId?: string
): RunBrowserSession | undefined {
  const run = byRun.get(runId)
  const session = run?.sessions.get(siteId ?? GENERAL)
  if (run && session) run.current = session
  return session
}

/** Forget a website's browser that closed under the run. */
export function dropRunBrowserSession(runId: string, siteId: string): void {
  byRun.get(runId)?.sessions.delete(siteId)
}

export function registerRunBrowserSession(runId: string, session: RunBrowserSession): void {
  const sessions = byRun.get(runId)?.sessions ?? new Map<string, RunBrowserSession>()
  sessions.set(session.siteId ?? GENERAL, session)
  byRun.set(runId, { sessions, current: session })
  if ((session.browserSessionId || session.release) && !detachOnSwitch.has(runId)) {
    detachOnSwitch.set(
      runId,
      onBeforeRemoteTransportChange(() => {
        void closeRunBrowserSessions(runId)
      })
    )
  }
}

/**
 * Close the run's browser session. Idempotent, and best-effort: a session the
 * runtime already reaped must not fail a run that has otherwise finished.
 */
export function closeRunBrowserSessions(runId: string): Promise<void> {
  const pending = closing.get(runId)
  if (pending) return pending
  const done = releaseRunBrowser(runId).finally(() => closing.delete(runId))
  closing.set(runId, done)
  return done
}

async function releaseRunBrowser(runId: string): Promise<void> {
  detachOnSwitch.get(runId)?.()
  detachOnSwitch.delete(runId)
  primedRuns.delete(runId)
  const run = byRun.get(runId)
  const approval = approvals.get(runId)
  approvals.delete(runId)
  byRun.delete(runId)
  try {
    await Promise.all(
      [...(run?.sessions.values() ?? [])].map((session) => releaseSession(runId, session, approval))
    )
  } finally {
    approval?.clear()
  }
}

async function releaseSession(
  runId: string,
  session: RunBrowserSession,
  approval: ReturnType<typeof createInteractiveApprovalScope> | undefined
): Promise<void> {
  try {
    if (session.release) {
      await session.release()
    } else if (session.localOwner) {
      const { releaseOwner } = await import("@/lib/browser/shared-local-browser")
      await releaseOwner(session.localOwner)
    } else if (session.browserSessionId) {
      // Dispatch synchronously, before the route changes. Retaining the
      // original transport lets that one request finish after the switch.
      const remote = getActiveRemoteTransport()
      const release = remote && retainRemoteTransport(remote)
      try {
        await (approval ?? transport).call("browser_session_close", {
          browserSessionId: session.browserSessionId,
        })
      } finally {
        release?.()
      }
    }
  } catch (error) {
    loggers.network.warn("workflow browser session close failed", {
      runId,
      error: String(error),
    })
  }
}

/** Test-only. */
export function __resetRunBrowserSessionsForTesting(): void {
  for (const detach of detachOnSwitch.values()) detach()
  detachOnSwitch.clear()
  closing.clear()
  byRun.clear()
  approvals.clear()
  primedRuns.clear()
}
