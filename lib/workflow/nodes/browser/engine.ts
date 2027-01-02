/** Browser workflow steps share a run-scoped session independently of chat panes. */
import { routeEngine, type BrowserEngine, type EngineRoute } from "@/lib/browser/agent-engine"
import { browserClient } from "@/lib/browser/client"
import {
  isBrowserDomainAuthorized,
  primeBrowserDomainGrants,
} from "@/lib/browser/domain-authorization"
import { resolveTrustTier, type TrustTier } from "@/lib/browser/protocol"
import { RemoteChromiumEngine } from "@/lib/browser/remote-chromium-engine"
import { siteRefusal, holdReadySite } from "@/lib/browser/site-session"
import { gateBrowserEngine } from "@/lib/browser/submission-gate"
import {
  BrowserSiteError,
  browserSiteName,
  coveringDomain,
  findProjectBrowserSite,
  getBrowserSite,
  listBrowserSites,
  type BrowserSite,
} from "@/lib/db/browser-sites"
import { transport } from "@/lib/tauri"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { nonRetryable } from "../shared/executor-support"
import {
  clearPrimedBrowserRuns,
  dropRunBrowserSession,
  getRunBrowserSession,
  getRunBrowserApproval,
  requiresBrowserDeviceApproval,
  isRunBrowserGrantsPrimed,
  markRunBrowserGrantsPrimed,
  registerRunBrowserSession,
  switchRunBrowserSession,
} from "./session-registry"

export interface ResolvedBrowserEngine {
  engine: BrowserEngine
  backend: "embedded" | "local-chromium" | "remote-chromium"
  tier: TrustTier
}

export interface BrowserStepNeeds {
  /** The step opens the URL. Others act on the page that an earlier step opened. */
  opens?: boolean
  /** The step finds elements by what a recording saved about them. */
  recordedTargets?: boolean
}

/** A shared Host leaves this out of what it offers its members. */
const RECORDED_TARGET_OPERATION = "browser_recording_ref"

function isPublicWeb(url: string): boolean {
  return /^https?:\/\//i.test(url) && resolveTrustTier(url) !== "trusted"
}

/** Why no website serves `url` for this run, for an author who connected one. */
async function missingSiteStep(url: string, projectId: string | undefined): Promise<string> {
  const site = (await listBrowserSites()).find((row) => coveringDomain(row, url) !== null)
  if (!site) return ""
  const name = browserSiteName(site)
  if (!projectId)
    return ` The website "${name}" covers it, but this run has no workspace. Run it in the workspace that uses the website.`
  if (site.providerRef.projectId !== projectId)
    return ` The website "${name}" covers it, but this workspace does not use it. Choose this workspace for it under Settings, External services.`
  return ` The website "${name}" covers it, but is paused. Resume it under Settings, External services.`
}

/**
 * The website this run opens `url` with, or undefined when the run's general
 * browser does. A paused website counts as absent, so a domain grant the project
 * made by itself goes on working. One that is not ready stops the run: another
 * browser would open the page as someone else.
 */
async function siteForRun(
  ctx: StepExecutionContext,
  url: string,
  kind: string
): Promise<BrowserSite | undefined> {
  if (!isPublicWeb(url)) return undefined
  const site = await findProjectBrowserSite(ctx.projectId, url)
  if (!site || site.status === "suspended") return undefined
  const refusal = siteRefusal(site)
  if (refusal) throw nonRetryable(`${kind}: ${refusal.message}`)
  return site
}

function assertOnSite(site: BrowserSite, url: string, kind: string): void {
  if (url === "about:blank" || coveringDomain(site, url)) return
  const host = URL.canParse(url) ? new URL(url).host : url
  throw nonRetryable(`${kind}: ${host} is not one of the domains of "${browserSiteName(site)}".`)
}

/** {@link assertBrowserUrlAllowed}, with the step an author of a connected website is missing. */
async function assertGeneralUrlAllowed(
  ctx: StepExecutionContext,
  url: string,
  kind: string
): Promise<TrustTier> {
  try {
    return assertBrowserUrlAllowed(url, kind, ctx.projectId)
  } catch (error) {
    const step = await missingSiteStep(url, ctx.projectId)
    throw step && error instanceof Error ? nonRetryable(error.message + step) : error
  }
}

/**
 * The website whose browser the run is in. Reads the stored row, so pausing it
 * or taking it out of the project stops a run at its next step.
 */
async function currentRunSite(
  ctx: StepExecutionContext,
  siteId: string,
  kind: string
): Promise<BrowserSite> {
  const site = await getBrowserSite(siteId)
  if (!site || site.providerRef.projectId !== ctx.projectId)
    throw nonRetryable(`${kind}: this workspace no longer uses the website this page belongs to.`)
  const refusal = siteRefusal(site)
  if (refusal) throw nonRetryable(`${kind}: ${refusal.message}`)
  return site
}

/**
 * Refuse the page a run's browser is on when neither the project nor the website
 * that browser belongs to may reach it.
 */
export async function assertRunPageAllowed(
  ctx: StepExecutionContext,
  url: string,
  kind: string
): Promise<void> {
  const siteId = getRunBrowserSession(ctx.runId)?.siteId
  if (siteId === undefined) await assertGeneralUrlAllowed(ctx, url, kind)
  else assertOnSite(await currentRunSite(ctx, siteId, kind), url, kind)
}

/** Refuse a script that starts at `first` when any of its pages is out of reach. */
export async function assertRunPagesReachable(
  ctx: StepExecutionContext,
  first: string,
  rest: readonly string[],
  kind: string
): Promise<void> {
  await primeGrantsOnce(ctx.runId)
  const site = await siteForRun(ctx, first, kind)
  for (const url of [first, ...rest]) {
    if (site) assertOnSite(site, url, kind)
    else await assertGeneralUrlAllowed(ctx, url, kind)
  }
}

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
  const current = getRunBrowserSession(ctx.runId)
  if (!needs.opens && current?.siteId) {
    const { siteId } = current
    const name = browserSiteName(await currentRunSite(ctx, siteId, kind))
    if (!current.isOpen?.())
      throw nonRetryable(`${kind}: the browser of "${name}" closed. Open the page again first.`)
  }
  const site = needs.opens || !current ? await siteForRun(ctx, url, kind) : undefined
  if (site) return openRunSite(ctx, site, url, kind, needs)

  const existing = needs.opens ? switchRunBrowserSession(ctx.runId) : current
  // A step on an open page checks where that page is now (`assertRunPageAllowed`).
  const tier =
    needs.opens || !current ? await assertGeneralUrlAllowed(ctx, url, kind) : resolveTrustTier(url)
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

/** The run's browser on a connected website's own profile, kept until the run ends. */
async function openRunSite(
  ctx: StepExecutionContext,
  site: BrowserSite,
  url: string,
  kind: string,
  needs: BrowserStepNeeds
): Promise<ResolvedBrowserEngine> {
  const tier = resolveTrustTier(url)
  const existing = switchRunBrowserSession(ctx.runId, site.id)
  if (existing?.isOpen?.()) {
    return { engine: existing.engine, backend: existing.backend ?? "remote-chromium", tier }
  }
  dropRunBrowserSession(ctx.runId, site.id)
  const approval = getRunBrowserApproval(ctx.runId)
  try {
    const session = await holdReadySite(site.id, "workflow", {
      caller: approval ?? transport,
      workspaceId: ctx.projectId,
    })
    registerRunBrowserSession(ctx.runId, {
      backend: session.backend,
      engine: session.engine,
      siteId: site.id,
      isOpen: session.isOpen,
      release: session.release,
    })
    if (needs.recordedTargets && !session.engine.resolveRecordedTarget)
      throw noRecordedTargets(kind)
    return { engine: session.engine, backend: session.backend, tier }
  } catch (error) {
    // A browser that is in use, or a site that did not answer, may be free or back later.
    if (error instanceof BrowserSiteError && !["busy", "unreachable"].includes(error.code))
      throw nonRetryable(`${kind}: ${error.message}`)
    throw error
  }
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
