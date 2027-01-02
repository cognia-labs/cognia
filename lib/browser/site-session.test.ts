import type { BrowserEngine } from "@/lib/browser/agent-engine"
import type { BrowserProfileRow } from "@/lib/db/browser-profiles"
import type { BrowserSite, BrowserSiteCheck } from "@/lib/db/browser-sites"

let tauri = true
let localInstalled = true
let cloudEnabled = true
const sites = new Map<string, BrowserSite>()
const profiles = new Map<string, Partial<BrowserProfileRow>>()

jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => ({ remoteBrowserEnabled: cloudEnabled }),
}))
jest.mock("@/lib/db/browser-profiles", () => ({
  ...jest.requireActual("@/lib/db/browser-profiles"),
  getBrowserProfile: async (id: string) => profiles.get(id),
}))
jest.mock("@/lib/db/browser-sites", () => ({
  ...jest.requireActual("@/lib/db/browser-sites"),
  getBrowserSite: async (id: string) => sites.get(id),
  recordBrowserProfileHome: async (id: string, home: { backend: string }) => {
    const homes = profiles.get(id)?.dataHomes ?? []
    if (!homes.some((entry) => entry.backend === home.backend))
      profiles.set(id, { ...profiles.get(id), dataHomes: [...homes, home] } as never)
  },
  recordBrowserSiteCheck: async (id: string, check: BrowserSiteCheck) => {
    const site = sites.get(id)!
    const status =
      check.state === "ready" ? "connected" : check.state === "moved" ? "degraded" : "needs-auth"
    const readiness = check.state === "ready" ? { readiness: check.readiness } : {}
    const next = { ...site, status, providerRef: { ...site.providerRef, ...readiness } }
    sites.set(id, next as BrowserSite)
    return next
  },
}))

const remoteCall = jest.fn()
jest.mock("@/lib/tauri", () => ({
  isTauri: () => tauri,
  transport: { call: (...args: unknown[]) => remoteCall(...args) },
}))

jest.mock("@/lib/browser/agent-engine", () => ({
  primeLocalBrowserRouting: jest.fn(async () => undefined),
  isLocalChromiumInstalled: () => localInstalled,
}))
jest.mock("@/lib/browser/local-render-scale", () => ({
  resolveLocalRenderScale: async () => 1,
}))

/** Chromium as it behaves: one holder per profile, and a sign-in the site keeps in it. */
const chromium = {
  open: new Map<string, string>(),
  emit: undefined as undefined | ((event: { type: string; sessionId: string }) => void),
  log: [] as string[],
}
const localBrowser = {
  createSession: jest.fn(async ({ id, profileId }: { id: string; profileId: string }) => {
    if (chromium.open.has(id)) throw new Error("browser_session_exists")
    if ([...chromium.open.values()].includes(profileId)) throw new Error("browser_profile_in_use")
    chromium.open.set(id, profileId)
    chromium.log.push(`open ${profileId}`)
  }),
  closeSession: jest.fn(async (id: string) => {
    if (!chromium.open.has(id)) throw new Error("browser_session_not_found")
    chromium.log.push(`close ${chromium.open.get(id)}`)
    chromium.open.delete(id)
  }),
  onEvent: jest.fn(async (listener: typeof chromium.emit) => {
    chromium.emit = listener
  }),
  start: jest.fn(async () => undefined),
  rpc: jest.fn(async (): Promise<void> => undefined),
}
jest.mock("@/lib/browser/local-client", () => ({
  get localBrowser() {
    return localBrowser
  },
}))

let verdict: BrowserSiteCheck | Error
const checkSiteSignIn = jest.fn(
  async (_site: BrowserSite, _engine: BrowserEngine, backend: string, _url?: string) => {
    if (verdict instanceof Error) throw verdict
    return verdict.state === "ready"
      ? { ...verdict, readiness: { ...verdict.readiness, backend } }
      : verdict
  }
)
jest.mock("@/lib/browser/site-check", () => ({
  checkSiteSignIn: (...args: Parameters<typeof checkSiteSignIn>) => checkSiteSignIn(...args),
}))

import {
  checkBrowserSite,
  closeSiteSession,
  eraseSiteProfileData,
  holdReadySite,
  openSiteWindow,
  resetSiteSessionsForTests,
  siteSessionsStore,
} from "./site-session"

const READY = {
  state: "ready",
  readiness: {
    backend: "local-chromium",
    url: "https://a.test/home",
    proof: "login-redirect",
    checkedAt: "",
  },
} as const

function add(id: string, status = "connected", ref: Partial<BrowserSite["providerRef"]> = {}) {
  profiles.set(`p-${id}`, { id: `p-${id}`, dataHomes: undefined })
  sites.set(id, {
    id,
    accountLabel: id,
    status,
    providerRef: {
      kind: "browser",
      profileId: `p-${id}`,
      workspaceId: `external-service:${id}`,
      allowedDomains: ["a.test"],
      allowUploads: false,
      ...ref,
    },
  } as unknown as BrowserSite)
}

const uses = () => siteSessionsStore.getState().uses
const confirmed = () => siteSessionsStore.getState().confirmed

beforeEach(() => {
  jest.clearAllMocks()
  resetSiteSessionsForTests()
  tauri = localInstalled = cloudEnabled = true
  sites.clear()
  profiles.clear()
  chromium.open.clear()
  chromium.log = []
  verdict = READY
  remoteCall.mockImplementation(async (command: string) => {
    if (command === "browser_runtime_status") return { healthy: true }
    if (command === "browser_session_ensure") return { id: "b1", pages: [{ url: "about:blank" }] }
    return undefined
  })
  add("shop")
})

describe("checking a site", () => {
  it("opens the site's own profile anew, stores what it saw and closes it", async () => {
    sites.set("shop", { ...sites.get("shop")!, status: "needs-auth" })
    const site = await checkBrowserSite("shop", { signedInUrl: "https://a.test/home" })
    expect(site.status).toBe("connected")
    expect(confirmed()).toEqual({ shop: true })
    expect(chromium.log).toEqual(["open p-shop", "close p-shop"])
    expect(checkSiteSignIn.mock.calls[0][3]).toBe("https://a.test/home")
    expect(uses()).toEqual({})
  })

  it("does not check inside the window the person is still using", async () => {
    const window = await openSiteWindow("shop")
    await expect(checkBrowserSite("shop")).rejects.toMatchObject({ code: "busy", detail: "person" })
    await window.release()
    await expect(checkBrowserSite("shop")).resolves.toMatchObject({ status: "connected" })
  })

  it("keeps the stored state when the site could not be reached", async () => {
    verdict = new Error("offline")
    await expect(checkBrowserSite("shop")).rejects.toThrow("offline")
    expect(sites.get("shop")!.status).toBe("connected")
    expect(confirmed()).toEqual({})
    expect(chromium.open.size).toBe(0)
  })
})

describe("work on a ready site", () => {
  it("proves a stored sign-in once after a start, then trusts it", async () => {
    const first = await holdReadySite("shop", "workflow")
    expect(checkSiteSignIn).toHaveBeenCalledTimes(1)
    await first.release()
    await (await holdReadySite("shop", "workflow")).release()
    expect(checkSiteSignIn).toHaveBeenCalledTimes(1)
  })

  it("refuses a sign-in that did not survive the restart, and stores that", async () => {
    verdict = { state: "signed-out" }
    await expect(holdReadySite("shop", "chat")).rejects.toMatchObject({ code: "sign-in-needed" })
    expect(sites.get("shop")!.status).toBe("needs-auth")
    expect(chromium.open.size).toBe(0)
  })

  it.each([
    ["needs-auth", "sign-in-needed"],
    ["pending", "check-needed"],
    ["degraded", "page-changed"],
    ["suspended", "paused"],
  ])("refuses a site that is %s without opening a browser", async (status, code) => {
    add("shop", status)
    await expect(holdReadySite("shop", "workflow")).rejects.toMatchObject({ code })
    expect(localBrowser.createSession).not.toHaveBeenCalled()
  })

  it("says so when the sign-in is in the other browser", async () => {
    add("shop", "connected", { readiness: { ...READY.readiness, backend: "remote-chromium" } })
    await expect(holdReadySite("shop", "workflow")).rejects.toMatchObject({
      code: "signed-in-elsewhere",
      detail: "remote-chromium",
    })
    expect(chromium.open.size).toBe(0)
  })

  it("waits for no one: other work is refused, and takes over only what is idle", async () => {
    let idle = false
    const chat = await holdReadySite("shop", "chat", { idle: () => idle })
    await expect(holdReadySite("shop", "workflow")).rejects.toMatchObject({
      code: "busy",
      detail: "chat",
    })
    idle = true
    const run = await holdReadySite("shop", "workflow")
    expect(chat.isOpen()).toBe(false)
    expect(uses()).toEqual({ shop: ["workflow"] })
    await chat.release()
    expect(run.isOpen()).toBe(true)
  })

  it("lets the person join and take over, and ends with its last holder", async () => {
    const run = await holdReadySite("shop", "workflow")
    const window = await openSiteWindow("shop")
    expect(window).toMatchObject({ backend: "local-chromium", sessionId: run.sessionId })
    // The sign-in is the person's: nothing may offer to keep the password.
    expect(localBrowser.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ captureCredentials: false })
    )
    expect(uses()).toEqual({ shop: ["workflow", "person"] })
    await window.release()

    // Looking on stops nothing. Clicking or typing does, until the window closes.
    const acting = await openSiteWindow("shop")
    if (acting.backend !== "local-chromium") throw new Error("expected the local browser")
    acting.takeOver()
    await expect(run.engine.back()).rejects.toMatchObject({ code: "browser_control_held_by_human" })
    await acting.release()
    await expect(run.engine.back()).resolves.toBeUndefined()

    const last = await openSiteWindow("shop")
    await run.release()
    expect(chromium.open.size).toBe(1)
    await last.release()
    expect(chromium.open.size).toBe(0)
  })

  it("keeps two sites on one domain in two profiles", async () => {
    add("shop-2")
    const [one, two] = [await holdReadySite("shop", "chat"), await holdReadySite("shop-2", "chat")]
    expect(one.sessionId).not.toBe(two.sessionId)
    expect([...chromium.open.values()]).toEqual(["p-shop", "p-shop-2"])
  })

  it("closes under its holder when the site is paused or the browser goes away", async () => {
    const run = await holdReadySite("shop", "workflow")
    await closeSiteSession("shop")
    expect(run.isOpen()).toBe(false)
    expect(confirmed()).toEqual({})
    const again = await holdReadySite("shop", "workflow")
    chromium.emit?.({ type: "session.closed", sessionId: again.sessionId })
    expect(again.isOpen()).toBe(false)
  })

  it("takes back a browser this window forgot by reloading", async () => {
    chromium.open.set("website-p-shop", "p-shop")
    const run = await holdReadySite("shop", "workflow")
    expect(run.isOpen()).toBe(true)
    expect(chromium.log[0]).toBe("close p-shop")
  })

  it("is refused as busy when another window of Cognia has the profile", async () => {
    chromium.open.set("another", "p-shop")
    await expect(holdReadySite("shop", "workflow")).rejects.toMatchObject({ code: "busy" })
  })
})

describe("without Cognia's own Chromium", () => {
  beforeEach(() => {
    localInstalled = false
  })

  it("opens the profile in the cloud browser of the site's project, on its domains", async () => {
    add("shop", "connected", { projectId: "proj" })
    const run = await holdReadySite("shop", "workflow")
    expect(run.backend).toBe("remote-chromium")
    expect(remoteCall).toHaveBeenCalledWith("browser_session_ensure", {
      chatSessionId: "website:shop",
      workspaceId: "proj",
      profileId: "p-shop",
      backendPreference: "remote-chromium",
      userEnabled: true,
      domainGrants: ["a.test"],
    })
    await run.release()
    expect(remoteCall).toHaveBeenCalledWith("browser_session_close", { browserSessionId: "b1" })
  })

  it("starts anew when the Host still has the window the person signed in with", async () => {
    remoteCall.mockImplementation(async (command: string) => {
      if (command === "browser_runtime_status") return { healthy: true }
      if (command !== "browser_session_ensure") return undefined
      const closed = remoteCall.mock.calls.some(([name]) => name === "browser_session_close")
      return closed ? { id: "new", pages: [] } : { id: "old", pages: [{ url: "https://a.test/" }] }
    })
    expect((await holdReadySite("shop", "workflow")).sessionId).toBe("new")
  })

  it("goes back to the workspace that holds the sign-in after the project changed", async () => {
    add("shop", "connected", { projectId: "other" })
    profiles.set("p-shop", {
      id: "p-shop",
      dataHomes: [{ backend: "remote-chromium", workspaceId: "proj" }],
    })
    const window = await openSiteWindow("shop")
    expect(window).toMatchObject({ workspaceId: "proj", chatSessionId: "website:shop" })
    expect(uses()).toEqual({ shop: ["person"] })
    await expect(holdReadySite("shop", "chat")).rejects.toMatchObject({ code: "busy" })
    await window.release()
    await window.release()
    expect(uses()).toEqual({})
  })

  it("names the approval that only a person on this device can give", async () => {
    remoteCall.mockImplementation(async (command: string) => {
      if (command === "browser_runtime_status") return { healthy: true }
      throw Object.assign(new Error("x"), { code: "interactive_approval_required" })
    })
    await expect(holdReadySite("shop", "chat")).rejects.toMatchObject({ code: "approval-needed" })
  })

  it.each<[string, () => void]>([
    ["the cloud browser is switched off", () => (cloudEnabled = false)],
    ["the runtime is not healthy", () => remoteCall.mockResolvedValue({ healthy: false })],
    ["no Host answers", () => remoteCall.mockRejectedValue(new Error("offline"))],
  ])("names what is missing when %s", async (_why, arrange) => {
    arrange()
    await expect(holdReadySite("shop", "workflow")).rejects.toMatchObject({ code: "no-browser" })
  })
})

describe("erasing a profile", () => {
  const homes = [
    { backend: "local-chromium" as const },
    { backend: "remote-chromium" as const, workspaceId: "proj" },
  ]

  it("erases every copy it was opened in, and nothing when there is none", async () => {
    await eraseSiteProfileData("p-shop")
    expect(localBrowser.rpc).not.toHaveBeenCalled()
    profiles.set("p-shop", { id: "p-shop", dataHomes: homes })
    await eraseSiteProfileData("p-shop")
    expect(localBrowser.rpc).toHaveBeenCalledWith("browser.profile.delete", { profileId: "p-shop" })
    expect(remoteCall).toHaveBeenCalledWith("browser_profile_delete", {
      workspaceId: "proj",
      profileId: "p-shop",
    })
  })

  it("fails when a copy is open or out of reach", async () => {
    profiles.set("p-shop", { id: "p-shop", dataHomes: homes })
    localBrowser.rpc.mockRejectedValueOnce(new Error("browser_profile_in_use"))
    await expect(eraseSiteProfileData("p-shop")).rejects.toMatchObject({ code: "data-in-use" })
    tauri = false
    await expect(eraseSiteProfileData("p-shop")).rejects.toMatchObject({ code: "data-unreachable" })
  })
})
