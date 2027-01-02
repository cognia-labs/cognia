import type { BrowserEngine } from "@/lib/browser/agent-engine"
import type { BrowserSite } from "@/lib/db/browser-sites"

let site: BrowserSite | undefined
const findProjectBrowserSite = jest.fn(async (projectId: string | undefined, url: string) =>
  projectId === "proj" && url.startsWith("https://shop.test") ? site : undefined
)
jest.mock("@/lib/db/browser-sites", () => ({
  findProjectBrowserSite: (...args: [string | undefined, string]) =>
    findProjectBrowserSite(...args),
}))
jest.mock("@/lib/db/sessions", () => ({
  getSession: async (id: string) => (id === "chat" ? { id, projectId: "proj" } : { id }),
}))
jest.mock("@/lib/tauri/interactive-approval", () => ({
  createInteractiveApprovalScope: () => ({ call: jest.fn() }),
}))

const engineOf = (label: string) =>
  ({
    backend: label,
    navigate: jest.fn(async () => undefined),
    waitForLoad: jest.fn(async () => undefined),
    act: jest.fn(async () => label),
    getPage: jest.fn(async () => ({ url: "", title: label })),
  }) as unknown as jest.Mocked<BrowserEngine>

let open = true
let holdOptions: { idle?: () => boolean } = {}
const release = jest.fn(async () => undefined)
let siteEngine: jest.Mocked<BrowserEngine>
const holdReadySite = jest.fn(async (id: string, _use: string, options: typeof holdOptions) => {
  holdOptions = options
  open = true
  return { connectionId: id, engine: siteEngine, isOpen: () => open, release }
})
jest.mock("@/lib/browser/site-session", () => ({
  holdReadySite: (...args: Parameters<typeof holdReadySite>) => holdReadySite(...args),
}))

import { resetSiteChatEnginesForTests, SITE_CHAT_IDLE_MS, siteChatEngine } from "./site-chat-engine"

const PAGE = "https://shop.test/orders"
let routed: jest.Mocked<BrowserEngine>

beforeEach(() => {
  jest.clearAllMocks()
  resetSiteChatEnginesForTests()
  routed = engineOf("routed")
  siteEngine = engineOf("site")
  site = { id: "s1", status: "connected", providerRef: { projectId: "proj" } } as BrowserSite
})

it("gives a chat of the site's project the site's own browser, once", async () => {
  const engine = siteChatEngine("chat", "", routed)
  await engine.navigate(PAGE)
  await siteChatEngine("chat", PAGE, routed).act("b", "click", {})
  expect(siteChatEngine("chat", PAGE, routed)).toBe(engine)
  expect(holdReadySite).toHaveBeenCalledTimes(1)
  expect(siteEngine.navigate).toHaveBeenCalledWith(PAGE)
  expect(routed.navigate).not.toHaveBeenCalled()
})

it("opens the site once for calls made together", async () => {
  const engine = siteChatEngine("chat", PAGE, routed)
  await Promise.all([engine.getPage(), engine.getPage()])
  expect(holdReadySite).toHaveBeenCalledTimes(1)
})

it("leaves every other chat and page on the browser the router picked", async () => {
  await siteChatEngine("elsewhere", PAGE, routed).navigate(PAGE)
  await siteChatEngine("chat", "", routed).navigate("https://other.test/")
  expect(routed.navigate).toHaveBeenCalledTimes(2)
  expect(holdReadySite).not.toHaveBeenCalled()
})

it("never falls back to another browser when the site is not ready", async () => {
  holdReadySite.mockRejectedValueOnce(new Error("needs you to sign in"))
  await expect(siteChatEngine("chat", "", routed).navigate(PAGE)).rejects.toThrow("sign in")
  expect(routed.navigate).not.toHaveBeenCalled()
})

it("goes back to the routed browser when the site is paused, and gives the site up", async () => {
  await siteChatEngine("chat", "", routed).navigate(PAGE)
  site = { ...site!, status: "suspended" }
  await siteChatEngine("chat", PAGE, routed).getPage()
  expect(release).toHaveBeenCalledTimes(1)
  expect(routed.getPage).toHaveBeenCalled()
})

it("returns to the page it was on when the browser was closed or given away", async () => {
  await siteChatEngine("chat", "", routed).navigate(PAGE)
  expect(holdOptions.idle?.()).toBe(true)
  open = false
  await siteChatEngine("chat", PAGE, routed).act("b", "click", {})
  expect(siteEngine.navigate).toHaveBeenLastCalledWith(PAGE)
  expect(siteEngine.waitForLoad).toHaveBeenCalled()
})

it("is not idle while a call is under way", async () => {
  let finish = () => {}
  siteEngine.act.mockImplementation(() => new Promise((done) => (finish = () => done("" as never))))
  const engine = siteChatEngine("chat", PAGE, routed)
  const acting = engine.act("b", "click", {})
  while (!siteEngine.act.mock.calls.length) await new Promise((done) => setImmediate(done))
  expect(holdOptions.idle?.()).toBe(false)
  finish()
  await acting
  expect(holdOptions.idle?.()).toBe(true)
})

it("gives the site's browser back after the chat left it alone", async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate"] })
  try {
    await siteChatEngine("chat", "", routed).navigate(PAGE)
    jest.advanceTimersByTime(SITE_CHAT_IDLE_MS - 1)
    expect(release).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(release).toHaveBeenCalledTimes(1)
  } finally {
    jest.useRealTimers()
  }
})
