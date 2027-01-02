/**
 * The one live browser of each connected website, on that site's own profile.
 *
 * A profile can be open once: Chromium holds its directory. So a site has at
 * most one session in this window, shared by whoever has a reason to hold it:
 *
 * - the person, in the window Settings opens. They may always join, which is
 *   how they take over from a running task;
 * - one piece of work at a time (a check, a chat, a workflow run, a read).
 *
 * The session lives on Cognia's own Chromium when this computer has it, and on
 * the cloud browser otherwise. The two keep separate data: a sign-in made in
 * one is not there in the other.
 *
 * Work gets the engine behind {@link guardSiteEngine}, never the bare one. And
 * it gets it only after the sign-in was seen to work since Cognia started
 * ({@link holdReadySite}): a stored "connected" says what was true then.
 */

import { createMutex, type Mutex } from "@cognia/primitives"
import { createStore } from "zustand/vanilla"

import type { BrowserEngine } from "@/lib/browser/agent-engine"
import { isLocalChromiumInstalled, primeLocalBrowserRouting } from "@/lib/browser/agent-engine"
import { localBrowser } from "@/lib/browser/local-client"
import { LocalChromiumEngine, toLocalBrowserError } from "@/lib/browser/local-chromium-engine"
import { resolveLocalRenderScale } from "@/lib/browser/local-render-scale"
import {
  REMOTE_BROWSER_APPROVAL_OPERATIONS,
  RemoteChromiumEngine,
} from "@/lib/browser/remote-chromium-engine"
import { checkSiteSignIn } from "@/lib/browser/site-check"
import { guardSiteEngine } from "@/lib/browser/site-guard"
import { getBrowserProfile } from "@/lib/db/browser-profiles"
import {
  BrowserSiteError,
  browserSiteName,
  getBrowserSite,
  recordBrowserProfileHome,
  recordBrowserSiteCheck,
  type BrowserSite,
  type BrowserSiteCheck,
} from "@/lib/db/browser-sites"
import { getSettings } from "@/lib/db/settings"
import { isTauri, transport } from "@/lib/tauri"
import { createInteractiveApprovalScope } from "@/lib/tauri/interactive-approval"
import type { Transport } from "@/lib/tauri/transport-types"
import type { BrowserSiteBackend } from "@cognia/plugin-contract/types/external-service"

/** What a site's browser can be held for. */
export type SiteWork = "check" | "chat" | "workflow" | "read"
export type SiteUse = "person" | SiteWork

type Caller = Pick<Transport, "call">

export interface SiteSessionOptions {
  /** The transport the cloud browser is reached through, with any approval it carries. */
  caller?: Caller
  /** Workspace whose cloud browser opens the profile, when it was never opened before. */
  workspaceId?: string
  /** Whether work of another kind may take the session over now. Absent means never. */
  idle?: () => boolean
}

export interface SiteSession {
  readonly connectionId: string
  readonly backend: BrowserSiteBackend
  readonly sessionId: string
  /** What work drives the site with, behind {@link guardSiteEngine}. */
  readonly engine: BrowserEngine
  /** False once the session closed under its holder. */
  isOpen(): boolean
  /** Let go. The browser closes with its last holder. */
  release(): Promise<void>
}

/** Cognia's own check also needs the engine as it is: a sign-in page may be off the site. */
interface HeldSession extends SiteSession {
  readonly bare: BrowserEngine
  takeOver(): void
}

/** The browser window a person opened on a site. */
export type SiteWindow = { release(): Promise<void> } & (
  | {
      backend: "local-chromium"
      sessionId: string
      /** The person clicked or typed: work stands back until they let go. */
      takeOver(): void
    }
  | { backend: "remote-chromium"; chatSessionId: string; workspaceId: string }
)

interface Live {
  connectionId: string
  backend: BrowserSiteBackend
  sessionId: string
  bare: BrowserEngine
  engine: BrowserEngine
  holders: Map<symbol, { use: SiteUse; idle?: () => boolean; acts?: boolean }>
  close(): Promise<void>
}

export interface SiteSessionsState {
  /** Connection id → what its browser is being used for right now. */
  uses: Record<string, readonly SiteUse[]>
  /** Connection ids whose sign-in was seen to work since Cognia started. */
  confirmed: Record<string, true>
}

export const siteSessionsStore = createStore<SiteSessionsState>(() => ({
  uses: {},
  confirmed: {},
}))

const lives = new Map<string, Live>()
/** Cloud windows the person has open. The preview owns that session, not this module. */
const remoteWindows = new Map<string, number>()
const locks = new Map<string, Mutex>()
let listening: Promise<unknown> | null = null

function exclusively<T>(connectionId: string, work: () => Promise<T>): Promise<T> {
  let lock = locks.get(connectionId)
  if (!lock) locks.set(connectionId, (lock = createMutex()))
  return lock.runExclusive(work)
}

function publishUses(connectionId: string): void {
  const held = [...(lives.get(connectionId)?.holders.values() ?? [])].map((holder) => holder.use)
  if (remoteWindows.has(connectionId)) held.push("person")
  siteSessionsStore.setState((state) => {
    const uses = { ...state.uses }
    if (held.length) uses[connectionId] = held
    else delete uses[connectionId]
    return { uses }
  })
}

function setConfirmed(connectionId: string, value: boolean): void {
  siteSessionsStore.setState((state) => {
    if (Boolean(state.confirmed[connectionId]) === value) return state
    const confirmed = { ...state.confirmed }
    if (value) confirmed[connectionId] = true
    else delete confirmed[connectionId]
    return { confirmed }
  })
}

/** Which browser opens a site's profile here. */
export async function siteBrowserBackend(): Promise<BrowserSiteBackend> {
  if (!isTauri()) return "remote-chromium"
  await primeLocalBrowserRouting()
  return isLocalChromiumInstalled() ? "local-chromium" : "remote-chromium"
}

/**
 * What a person's own click reaches a site's browser through. On a paired device
 * that click approves driving the Host's browser, so call it from the click only.
 */
export async function approvedSiteCaller(): Promise<Caller> {
  const scope = createInteractiveApprovalScope(REMOTE_BROWSER_APPROVAL_OPERATIONS)
  if ((await siteBrowserBackend()) === "remote-chromium") await scope.authorize()
  return scope
}

/** The conversation id a site's cloud session is bound to. It is no one's chat. */
function siteRemoteChatId(connectionId: string): string {
  return `website:${connectionId}`
}

/** The workspace whose cloud browser holds the site's data, or the one to start in. */
async function siteRemoteWorkspace(site: BrowserSite, fallback?: string): Promise<string> {
  const profile = await getBrowserProfile(site.providerRef.profileId)
  const home = profile?.dataHomes?.find((entry) => entry.backend === "remote-chromium")
  return home?.workspaceId ?? site.providerRef.projectId ?? fallback ?? "default"
}

function codeOf(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined
  return typeof code === "string" ? code : error instanceof Error ? error.message : String(error)
}

function busy(site: BrowserSite, detail: string, cause?: unknown): BrowserSiteError {
  return new BrowserSiteError(
    "busy",
    `The browser of "${browserSiteName(site)}" is in use (${detail}). Try again when it is free.`,
    detail,
    { cause }
  )
}

function noBrowser(reason: string, cause?: unknown): BrowserSiteError {
  return new BrowserSiteError(
    "no-browser",
    `No browser here can open this website's profile (${reason}). Install Cognia's Chromium on the ` +
      `desktop app, or connect a Host with the cloud browser switched on.`,
    reason,
    { cause }
  )
}

function forget(connectionId: string): void {
  lives.delete(connectionId)
  publishUses(connectionId)
}

function watchClosedSessions(): Promise<unknown> {
  listening ??= localBrowser
    .onEvent((event) => {
      if (event.type !== "session.closed") return
      for (const live of lives.values())
        if (live.sessionId === event.sessionId) forget(live.connectionId)
    })
    .catch((error) => {
      listening = null
      throw error
    })
  return listening
}

async function openLocal(site: BrowserSite): Promise<Pick<Live, "sessionId" | "bare" | "close">> {
  const { profileId } = site.providerRef
  const id = `website-${profileId}`
  await watchClosedSessions()
  await recordBrowserProfileHome(profileId, { backend: "local-chromium" })
  const create = async () =>
    localBrowser.createSession({
      id,
      kind: "local",
      profileId,
      headless: true,
      captureCredentials: false,
      deviceScaleFactor: await resolveLocalRenderScale(),
    })
  try {
    await create().catch(async (error: unknown) => {
      // Reloading this window forgets a session that Chromium still has open.
      const code = codeOf(toLocalBrowserError(error))
      if (code !== "browser_session_exists" && code !== "browser_profile_in_use") throw error
      await localBrowser.closeSession(id)
      return create()
    })
  } catch (error) {
    const coded = toLocalBrowserError(error)
    const code = codeOf(coded)
    if (code === "browser_profile_in_use" || code === "browser_session_not_found")
      throw busy(site, code, coded)
    if (code === "chromium_not_installed") throw noBrowser(code, coded)
    throw coded
  }
  return {
    sessionId: id,
    bare: new LocalChromiumEngine(id, "local-chromium"),
    close: () => localBrowser.closeSession(id),
  }
}

/** A cloud session for the site that nobody has used yet. */
async function ensureRemote(
  site: BrowserSite,
  caller: Caller,
  workspaceId: string
): Promise<string> {
  const ensure = () =>
    caller.call<{ id: string; pages?: { url?: string }[] }>("browser_session_ensure", {
      chatSessionId: siteRemoteChatId(site.id),
      workspaceId,
      profileId: site.providerRef.profileId,
      backendPreference: "remote-chromium",
      userEnabled: true,
      domainGrants: site.providerRef.allowedDomains,
    })
  const session = await ensure()
  // The Host keeps the session of a window that was closed until it idles out.
  const used = session.pages?.some((page) => page.url && page.url !== "about:blank")
  if (!used) return session.id
  await caller.call("browser_session_close", { browserSessionId: session.id })
  return (await ensure()).id
}

async function openRemote(
  site: BrowserSite,
  options: SiteSessionOptions
): Promise<Pick<Live, "sessionId" | "bare" | "close">> {
  const caller = options.caller ?? transport
  if (!(await getSettings()).remoteBrowserEnabled) throw noBrowser("browser_remote_disabled")
  const workspaceId = await siteRemoteWorkspace(site, options.workspaceId)
  const status = await caller
    .call<{ healthy?: boolean; reason?: string | null }>("browser_runtime_status", { workspaceId })
    .catch((error: unknown) => {
      throw noBrowser(codeOf(error), error)
    })
  if (!status?.healthy) throw noBrowser(status?.reason ?? "browser_runtime_unhealthy")
  await recordBrowserProfileHome(site.providerRef.profileId, {
    backend: "remote-chromium",
    workspaceId,
  })
  let sessionId: string
  try {
    sessionId = await ensureRemote(site, caller, workspaceId)
  } catch (error) {
    const code = codeOf(error)
    if (code.includes("browser_profile_in_use")) throw busy(site, code, error)
    if (code === "interactive_approval_required")
      throw new BrowserSiteError(
        "approval-needed",
        `This device has to approve using "${browserSiteName(site)}" on the Host's browser, and only ` +
          `a person can do that. Check the site under Settings, External services, or run the ` +
          `workflow by hand. Chats use the site when they run on the Host.`,
        browserSiteName(site),
        { cause: error }
      )
    throw error
  }
  return {
    sessionId,
    bare: new RemoteChromiumEngine(sessionId, caller),
    close: () => caller.call("browser_session_close", { browserSessionId: sessionId }),
  }
}

/** Hold a site's browser for `use`, opening it when nobody has it. */
function openSiteSession(
  site: BrowserSite,
  use: SiteUse,
  options: SiteSessionOptions = {}
): Promise<HeldSession> {
  return exclusively(site.id, async () => {
    let live = lives.get(site.id)
    if (use !== "person") {
      // The person is never refused. Work is, while they or other work hold it.
      if (remoteWindows.has(site.id)) throw busy(site, "person")
      if (live) {
        for (const holder of live.holders.values())
          if (!holder.idle?.()) throw busy(site, holder.use)
        // Work never continues on a page that other work left behind.
        forget(site.id)
        await live.close()
        live = undefined
      }
    }
    if (!live) {
      const backend = await siteBrowserBackend()
      const opened =
        backend === "local-chromium" ? await openLocal(site) : await openRemote(site, options)
      const holders: Live["holders"] = new Map()
      live = {
        connectionId: site.id,
        backend,
        ...opened,
        engine: guardSiteEngine(opened.bare, site.id, backend, () =>
          [...holders.values()].some(({ acts }) => acts)
        ),
        holders,
      }
      lives.set(site.id, live)
    }
    const held = live
    const token = Symbol(use)
    const holder: { use: SiteUse; idle?: () => boolean; acts?: boolean } = {
      use,
      idle: options.idle,
    }
    held.holders.set(token, holder)
    publishUses(site.id)
    const isOpen = () => lives.get(site.id) === held && held.holders.has(token)
    return {
      connectionId: site.id,
      backend: held.backend,
      sessionId: held.sessionId,
      bare: held.bare,
      engine: held.engine,
      takeOver: () => {
        holder.acts = true
      },
      isOpen,
      release: () =>
        exclusively(site.id, async () => {
          if (!isOpen()) return
          held.holders.delete(token)
          publishUses(site.id)
          if (held.holders.size) return
          forget(site.id)
          // A person who joined through the cloud preview keeps its session.
          if (!remoteWindows.has(site.id)) await held.close()
        }),
    }
  })
}

/**
 * Open the site's browser for the person, to sign in or to take over.
 *
 * On the cloud browser the preview opens the session itself, because a paired
 * device has to approve it there. Joining running work works the same way: the
 * Host answers with the session that work already has.
 */
export async function openSiteWindow(
  connectionId: string,
  options: Pick<SiteSessionOptions, "workspaceId"> = {}
): Promise<SiteWindow> {
  const site = await requireSite(connectionId)
  if ((await siteBrowserBackend()) === "local-chromium") {
    const { sessionId, takeOver, release } = await openSiteSession(site, "person")
    return { backend: "local-chromium", sessionId, takeOver, release }
  }
  if (!(await getSettings()).remoteBrowserEnabled) throw noBrowser("browser_remote_disabled")
  const workspaceId = await siteRemoteWorkspace(site, options.workspaceId)
  await recordBrowserProfileHome(site.providerRef.profileId, {
    backend: "remote-chromium",
    workspaceId,
  })
  remoteWindows.set(site.id, (remoteWindows.get(site.id) ?? 0) + 1)
  publishUses(site.id)
  let open = true
  return {
    backend: "remote-chromium",
    chatSessionId: siteRemoteChatId(site.id),
    workspaceId,
    release: async () => {
      if (!open) return
      open = false
      const left = (remoteWindows.get(site.id) ?? 1) - 1
      if (left > 0) remoteWindows.set(site.id, left)
      else remoteWindows.delete(site.id)
      publishUses(site.id)
    },
  }
}

/** Close a site's browser whoever holds it: it was paused or is being removed. */
export function closeSiteSession(connectionId: string): Promise<void> {
  setConfirmed(connectionId, false)
  return exclusively(connectionId, async () => {
    const live = lives.get(connectionId)
    if (!live) return
    forget(connectionId)
    await live.close()
  })
}

async function confirm(
  site: BrowserSite,
  session: HeldSession,
  signedInUrl?: string
): Promise<BrowserSite> {
  let check: BrowserSiteCheck
  try {
    check = await checkSiteSignIn(site, session.bare, session.backend, signedInUrl)
  } catch (error) {
    setConfirmed(site.id, false)
    throw error
  }
  const updated = await recordBrowserSiteCheck(site.id, check)
  setConfirmed(site.id, check.state === "ready")
  return updated
}

/**
 * See whether the profile reaches the site, and store what was seen.
 *
 * It always opens the profile anew. A sign-in that ends when the browser closes
 * would pass in the window it was made in and be gone for the next task.
 *
 * `signedInUrl` is the page the person was on when they said they were signed
 * in. Without it the last confirmed page is used.
 */
export async function checkBrowserSite(
  connectionId: string,
  options: SiteSessionOptions & { signedInUrl?: string } = {}
): Promise<BrowserSite> {
  const site = await requireSite(connectionId)
  const session = await openSiteSession(site, "check", options)
  try {
    return await confirm(site, session, options.signedInUrl)
  } finally {
    await session.release()
  }
}

async function requireSite(connectionId: string): Promise<BrowserSite> {
  const site = await getBrowserSite(connectionId)
  if (!site) throw new BrowserSiteError("not-found", "This website is no longer connected.")
  return site
}

/** Why work may not use the site now, or null. The message names the step that is missing. */
export function siteRefusal(site: BrowserSite): BrowserSiteError | null {
  const name = browserSiteName(site)
  const where = "Settings, External services"
  switch (site.status) {
    case "connected":
      return null
    case "suspended":
      return new BrowserSiteError("paused", `"${name}" is paused. Resume it under ${where}.`, name)
    case "degraded":
      return new BrowserSiteError(
        "page-changed",
        `The page that confirmed the sign-in to "${name}" has moved. Open it under ${where} and confirm again.`,
        name
      )
    case "pending":
      return new BrowserSiteError(
        "check-needed",
        `"${name}" has not been checked yet. Check it under ${where}.`,
        name
      )
    default:
      return new BrowserSiteError(
        "sign-in-needed",
        `"${name}" needs you to sign in. Open it under ${where}.`,
        name
      )
  }
}

/**
 * Hold a site for work, with its sign-in seen to work since Cognia started.
 *
 * Reads the stored row, not a copy: a site that was paused, removed or signed
 * out a moment ago is refused. A sign-in found to be gone is stored as such.
 */
export async function holdReadySite(
  connectionId: string,
  use: Exclude<SiteWork, "check">,
  options: SiteSessionOptions = {}
): Promise<SiteSession> {
  const site = await requireSite(connectionId)
  const refusal = siteRefusal(site)
  if (refusal) throw refusal
  const session = await openSiteSession(site, use, options)
  try {
    const { readiness } = site.providerRef
    if (readiness && readiness.backend !== session.backend)
      throw new BrowserSiteError(
        "signed-in-elsewhere",
        `"${browserSiteName(site)}" is signed in on ${readiness.backend === "local-chromium" ? "the desktop app's own Chromium" : "the cloud browser"}, not in the browser used here. Sign in here as well.`,
        readiness.backend
      )
    if (!siteSessionsStore.getState().confirmed[connectionId]) {
      const gone = siteRefusal(await confirm(site, session))
      if (gone) throw gone
    }
    return session
  } catch (error) {
    await session.release()
    throw error
  }
}

/**
 * Erase what the profile keeps in every browser it was opened in.
 *
 * Throws before the rows are touched when a copy cannot be reached or is open,
 * so the site stays listed and can be removed again.
 */
export async function eraseSiteProfileData(
  profileId: string,
  caller: Caller = transport
): Promise<void> {
  const profile = await getBrowserProfile(profileId)
  for (const home of profile?.dataHomes ?? []) {
    try {
      if (home.backend === "remote-chromium") {
        await caller.call("browser_profile_delete", { workspaceId: home.workspaceId, profileId })
      } else {
        if (!isTauri()) throw new Error("browser_local_unavailable")
        await localBrowser.start()
        await localBrowser.rpc("browser.profile.delete", { profileId })
      }
    } catch (error) {
      const inUse = codeOf(toLocalBrowserError(error)).includes("browser_profile_in_use")
      throw new BrowserSiteError(
        inUse ? "data-in-use" : "data-unreachable",
        inUse
          ? "The website's browser is still open. Close it and try again."
          : "The browser that holds this website's data cannot be reached from here.",
        home.backend,
        { cause: error }
      )
    }
  }
}

/** Test seam: forget every session without touching a runtime. */
export function resetSiteSessionsForTests(): void {
  lives.clear()
  remoteWindows.clear()
  locks.clear()
  listening = null
  siteSessionsStore.setState({ uses: {}, confirmed: {} })
}
