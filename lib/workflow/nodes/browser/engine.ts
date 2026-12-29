/** Browser workflow steps share a run-scoped session independently of chat panes. */
import { routeEngine, type BrowserEngine, type EngineRoute } from "@/lib/browser/agent-engine"
import { browserClient } from "@/lib/browser/client"
import {
  isBrowserDomainAuthorized,
  primeBrowserDomainGrants,
} from "@/lib/browser/domain-authorization"
import { resolveTrustTier, type TrustTier } from "@/lib/browser/protocol"
import { RemoteChromiumEngine } from "@/lib/browser/remote-chromium-engine"
import { gateBrowserEngine } from "@/lib/browser/submission-gate"
import { transport } from "@/lib/tauri"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { nonRetryable } from "../shared/executor-support"
import {
  clearPrimedBrowserRuns,
  getRunBrowserSession,
  getRunBrowserApproval,
  requiresBrowserDeviceApproval,
  isRunBrowserGrantsPrimed,
  markRunBrowserGrantsPrimed,
  registerRunBrowserSession,
} from "./session-registry"

export interface ResolvedBrowserEngine {
  engine: BrowserEngine
  backend: "embedded" | "local-chromium" | "remote-chromium"
  tier: TrustTier
}

export interface BrowserStepNeeds {
  /** The step finds elements by what a recording saved about them. */
  recordedTargets?: boolean
}

/** A shared Host leaves this out of what it offers its members. */
const RECORDED_TARGET_OPERATION = "browser_recording_ref"

function noRecordedTargets(kind: string): Error {
  return nonRetryable(
    `${kind}: the browser this run uses cannot find recorded elements, so nothing was replayed. ` +
      `A shared Host does not offer it to its members. ` +
      `Run the workflow on the desktop app or on a Host of your own.`
  )
}

function lacksRecordedTargets(operations: readonly string[] | undefined): boolean {
  return operations !== undefined && !operations.includes(RECORDED_TARGET_OPERATION)
}

async function primeGrantsOnce(runId: string): Promise<void> {
  if (isRunBrowserGrantsPrimed(runId)) return
  markRunBrowserGrantsPrimed(runId)
  try {
    await primeBrowserDomainGrants()
  } catch {
    // A failed prime leaves the snapshot empty, which denies rather than
    // permits. That is the safe direction.
  }
}

/**
 * Refuse a public URL this workspace never granted.
 *
 * `routeEngine`'s own behaviour for an unauthorized public URL is to fall
 * through to the embedded engine. For a person watching a pane that is a
 * graceful degrade. For a run with nobody present it is a policy bypass, so
 * the node stops instead, and never prompts.
 */
export function assertBrowserUrlAllowed(
  url: string,
  kind: string,
  workspaceId = "default"
): TrustTier {
  const tier = resolveTrustTier(url)
  if (
    /^https?:\/\//i.test(url) &&
    (tier === "trusted" || isBrowserDomainAuthorized(url, workspaceId))
  )
    return tier
  let host = url
  try {
    host = new URL(url).host
  } catch {
    // Keep the raw string. A URL this malformed is worth showing verbatim.
  }
  throw nonRetryable(
    `${kind}: ${host} is not an authorized browsing domain for this workspace. ` +
      `Grant it under Settings, Companion, Remote browser, then run this again. ` +
      `An unattended run never prompts and never falls back to the local pane.`
  )
}

/**
 * The engine a workflow step drives, behind the submission gate (ADR-0239
 * phase 2b): what its actions send to a site is planned in the workflow run's
 * origin, and a person is asked on the cockpit and the phone. The step's
 * signal withdraws what its own actions asked.
 */
export async function resolveRunBrowserEngine(
  ctx: StepExecutionContext,
  url: string,
  kind: string,
  needs: BrowserStepNeeds = {}
): Promise<ResolvedBrowserEngine> {
  const resolved = await resolveRunBrowserEngineUngated(ctx, url, kind, needs)
  if (needs.recordedTargets && !resolved.engine.resolveRecordedTarget) {
    throw noRecordedTargets(kind)
  }
  return {
    ...resolved,
    engine: gateBrowserEngine(
      resolved.engine,
      { kind: "workflow", workflowId: ctx.workflowId, runId: ctx.runId },
      { signal: ctx.signal }
    ),
  }
}

async function resolveRunBrowserEngineUngated(
  ctx: StepExecutionContext,
  url: string,
  kind: string,
  needs: BrowserStepNeeds
): Promise<ResolvedBrowserEngine> {
  await primeGrantsOnce(ctx.runId)
  const tier = assertBrowserUrlAllowed(url, kind, ctx.projectId)

  const existing = getRunBrowserSession(ctx.runId)
  if (existing) {
    if (needs.recordedTargets && lacksRecordedTargets(existing.operations)) {
      throw noRecordedTargets(kind)
    }
    return { engine: existing.engine, backend: existing.backend ?? "remote-chromium", tier }
  }

  let route: EngineRoute | undefined
  try {
    route = routeEngine(url, {
      domainAuthorized: isBrowserDomainAuthorized(url, ctx.projectId ?? "default"),
    })
  } catch {
    // `routeEngine` throws when it wants the remote engine and nothing is
    // bound, which is the ordinary state for a run. Fall through and mint one.
    route = undefined
  }

  // Reuse the pane only when it is genuinely there. Someone is watching, and
  // sharing the page they have open is the right answer for a manual run.
  if (route?.backend === "embedded" && browserClient.hasEmbedOwner()) {
    return { engine: route.engine, backend: "embedded", tier }
  }

  // When Cognia's local Chromium is installed on desktop, give this workflow
  // run its own isolated owner inside the shared session so it never collides
  // with any chat tab and closes its pages on `closeRunBrowserSessions`.
  if (route?.backend === "local-chromium") {
    const { ownedPageEngine } = await import("@/lib/browser/shared-local-browser")
    const owner = `workflow:${ctx.runId}`
    const engine = ownedPageEngine(owner)
    registerRunBrowserSession(ctx.runId, {
      backend: "local-chromium",
      localOwner: owner,
      engine,
    })
    return { engine, backend: "local-chromium", tier }
  }

  // A pane-bound remote engine is deliberately NOT reused. ADR-0085 binds one
  // BrowserSession to one parent chat session, so a background run taking over
  // the user's page is the same defect as stealing their focus.
  return { ...(await ensureRunRemoteSession(ctx, kind, needs)), tier }
}

async function ensureRunRemoteSession(
  ctx: StepExecutionContext,
  kind: string,
  needs: BrowserStepNeeds
): Promise<{ engine: BrowserEngine; backend: "remote-chromium" }> {
  const workspaceId = ctx.projectId ?? "default"
  const approval = getRunBrowserApproval(ctx.runId)
  if (!approval && requiresBrowserDeviceApproval())
    throw nonRetryable("The browser target changed. Start another manual run to approve it.")
  const caller = approval ?? transport

  // Asked first, for the reason the pane records: this is the one RPC the
  // gateway answers when `workspace-runtime-exec` is not compiled. Every other
  // one, `browser_capability` included, is refused with `browser_disabled`, so
  // asking it last means the build that most needs the explanation never
  // reaches it.
  const status = await caller
    .call<{ compiled?: boolean; healthy?: boolean; enabled?: boolean; reason?: string }>(
      "browser_runtime_status",
      { workspaceId }
    )
    .catch(() => null)
  if (status && status.compiled === false) {
    throw nonRetryable(
      `${kind}: this build has no remote browser runtime, and no browser pane is open to borrow. ` +
        `Open the Browser pane and run this from the desktop, or use a build with the runtime.`
    )
  }
  if (status && status.healthy === false) {
    throw nonRetryable(
      `${kind}: the remote browser runtime is not healthy (${status.reason ?? "unknown"}).`
    )
  }

  const readiness = await caller
    .call<{ capabilities?: string[]; operations?: string[] }>("browser_capability", {
      workspaceId,
      userEnabled: true,
    })
    .catch(() => null)
  if (!readiness?.capabilities?.includes("browser")) {
    throw nonRetryable(
      `${kind}: the remote browser is switched off for this workspace, and no browser pane is ` +
        `open to borrow. Enable it under Settings, Companion, Remote browser.`
    )
  }
  if (needs.recordedTargets && lacksRecordedTargets(readiness.operations)) {
    throw noRecordedTargets(kind)
  }

  const grants = await listGrantDomains(workspaceId)
  const summary = await caller.call<{ id: string }>("browser_session_ensure", {
    // Namespaced by run rather than by chat session: this session belongs to
    // the run and is closed with it, and it must never collide with the
    // conversation-bound one the pane owns.
    chatSessionId: `workflow:${ctx.runId}`,
    workspaceId,
    backendPreference: "remote-chromium",
    userEnabled: true,
    // The same grant set the node already enforced, so the runtime's own
    // pinned host resolver refuses independently of this process.
    domainGrants: grants,
  })

  const engine = new RemoteChromiumEngine(summary.id, caller)
  registerRunBrowserSession(ctx.runId, {
    browserSessionId: summary.id,
    operations: readiness.operations,
    engine,
  })
  return { engine, backend: "remote-chromium" }
}

async function listGrantDomains(workspaceId: string | undefined): Promise<string[]> {
  if (!workspaceId) return []
  try {
    const { listBrowserDomainGrants } = await import("@/lib/db/browser-profiles")
    return (await listBrowserDomainGrants(workspaceId)).map((grant) => grant.domain)
  } catch {
    return []
  }
}

/** Test-only. */
export function __resetBrowserEnginePrimingForTesting(): void {
  clearPrimedBrowserRuns()
}
