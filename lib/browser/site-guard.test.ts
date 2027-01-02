import type { BrowserEngine } from "@/lib/browser/agent-engine"
import type { BrowserSite } from "@/lib/db/browser-sites"

let row: BrowserSite | undefined
jest.mock("@/lib/db/browser-sites", () => ({
  ...jest.requireActual("@/lib/db/browser-sites"),
  getBrowserSite: async () => row,
}))

import { isSubmissionGuardedEngine } from "@/lib/browser/protocol"
import { RemoteChromiumEngine } from "@/lib/browser/remote-chromium-engine"
import { LocalBrowserOpError, LOCAL_UPLOAD_NEEDS_STAGING } from "./local-chromium-engine"
import { BROWSER_HELD_BY_PERSON, guardSiteEngine, siteStepNeedsPerson } from "./site-guard"

const site = (ref: Partial<BrowserSite["providerRef"]> = {}, status = "connected") =>
  ({
    id: "s1",
    accountLabel: "Shop",
    status,
    providerRef: { kind: "browser", allowedDomains: ["shop.test"], allowUploads: false, ...ref },
  }) as unknown as BrowserSite

const box = (ref: string, role: string, name: string, x = 0) => ({
  ref,
  role,
  name,
  tag: role === "textbox" ? "input" : "button",
  rect: { x, y: 0, width: 10, height: 10 },
})

let at = "https://shop.test/cart"
const raw = {
  navigate: jest.fn(async () => undefined),
  act: jest.fn(async () => ({ ok: true })),
  actAt: jest.fn(async () => ({ ok: true })),
  pressKey: jest.fn(async () => ({ ok: true })),
  setFiles: jest.fn(async (): Promise<void> => undefined),
  back: jest.fn(async () => undefined),
  getPage: jest.fn(async () => ({ url: at, title: "" })),
  fillCredential: jest.fn(),
  snapshot: jest.fn(async () => ({
    nodes: [
      box("pay", "button", "Pay $30.00", 20),
      box("card", "textbox", "Card number", 40),
      box("qty", "textbox", "Quantity", 60),
    ],
  })),
}
let personActs = false
const guarded = (backend: "local-chromium" | "remote-chromium" = "remote-chromium") =>
  guardSiteEngine(raw as unknown as BrowserEngine, "s1", backend, () => personActs)

beforeEach(() => {
  jest.clearAllMocks()
  at = "https://shop.test/cart"
  row = site()
  personActs = false
})

describe("the domains of the site", () => {
  it("refuses to open or work on any other page, and still lets the way back work", async () => {
    await expect(guarded().navigate("https://evil.test/")).rejects.toMatchObject({
      code: "left-domains",
    })
    at = "https://evil.test/landing"
    row = site({ allowUploads: true })
    for (const call of [
      guarded().snapshot(),
      guarded().act("qty", "fill", { text: "1" }),
      guarded().getPage(),
      guarded().setFiles("f", ["a"]),
    ])
      await expect(call).rejects.toMatchObject({ code: "left-domains" })
    expect(raw.act).not.toHaveBeenCalled()
    await guarded().back()
    expect(raw.back).toHaveBeenCalled()
  })
})

it("stops at the next action once the site is paused or removed", async () => {
  const engine = guarded()
  await engine.act("qty", "fill", { text: "1" })
  row = site({}, "suspended")
  await expect(engine.act("qty", "fill", { text: "2" })).rejects.toMatchObject({ code: "paused" })
  row = undefined
  await expect(engine.navigate("https://shop.test/")).rejects.toMatchObject({ code: "not-found" })
  expect(raw.act).toHaveBeenCalledTimes(1)
})

it("neither acts nor looks while the person works in the browser, and goes on after", async () => {
  const engine = guarded()
  personActs = true
  for (const call of [
    engine.act("qty", "fill", { text: "1" }),
    engine.navigate("https://shop.test/"),
    engine.back(),
    engine.snapshot(),
    engine.getPage(),
  ])
    await expect(call).rejects.toMatchObject({
      code: BROWSER_HELD_BY_PERSON,
      message: expect.stringContaining('"Shop"'),
    })
  expect(raw.act).not.toHaveBeenCalled()
  expect(raw.snapshot).not.toHaveBeenCalled()
  personActs = false
  await engine.act("qty", "fill", { text: "1" })
  expect(raw.act).toHaveBeenCalledTimes(1)
})

describe("uploads", () => {
  it("follows the site's switch at the time of the call", async () => {
    const engine = guarded()
    await expect(engine.setFiles("f", ["a.txt"])).rejects.toMatchObject({ code: "uploads-off" })
    expect(raw.setFiles).not.toHaveBeenCalled()
    row = site({ allowUploads: true })
    await engine.setFiles("f", ["a.txt"])
    expect(raw.setFiles).toHaveBeenCalledWith("f", ["a.txt"])
    row = site({ allowUploads: false })
    await expect(engine.setFiles("f", ["a.txt"])).rejects.toMatchObject({ code: "uploads-off" })
  })

  it("keeps two sites on one domain apart", async () => {
    const open = guarded()
    row = site({ allowUploads: true, profileId: "b" })
    await open.setFiles("f", ["a.txt"])
    row = site({ allowUploads: false, profileId: "a" })
    await expect(guarded().setFiles("f", ["a.txt"])).rejects.toMatchObject({ code: "uploads-off" })
  })

  it("sends the person to the site when this computer's browser wants their own pick", async () => {
    row = site({ allowUploads: true })
    raw.setFiles.mockRejectedValueOnce(new LocalBrowserOpError(LOCAL_UPLOAD_NEEDS_STAGING, "x"))
    await expect(guarded("local-chromium").setFiles("f", ["a"])).rejects.toMatchObject({
      code: "browser_human_input_required",
      message: expect.stringContaining("External services"),
    })
  })
})

describe("what the person does themselves", () => {
  it("refuses card fields and the button that pays, by element, key and position", async () => {
    const engine = guarded()
    await engine.snapshot()
    const theirs = { code: "browser_human_input_required" }
    await expect(engine.act("card", "fill", { text: "4111" })).rejects.toMatchObject(theirs)
    await expect(engine.act("pay", "click", {})).rejects.toMatchObject(theirs)
    await expect(engine.pressKey("Enter", "pay")).rejects.toMatchObject(theirs)
    await expect(engine.actAt!(25, 5, "click")).rejects.toMatchObject(theirs)
    await expect(engine.fillCredential({})).rejects.toMatchObject(theirs)
    expect(raw.act).not.toHaveBeenCalled()
    expect(raw.actAt).not.toHaveBeenCalled()

    await engine.act("qty", "fill", { text: "2" })
    await engine.actAt!(65, 5, "click")
    expect(raw.act).toHaveBeenCalledWith("qty", "fill", { text: "2" })
  })

  it.each([
    ["textbox", "CVV", true],
    ["textbox", "卡号", true],
    ["button", "立即支付", true],
    ["button", "Place your order", true],
    ["checkbox", "I'm not a robot", true],
    ["button", "Payment settings", false],
    ["link", "Payment history", false],
    ["textbox", "Business card title", false],
    ["searchbox", "Search", false],
    ["button", "Paywall report", false],
  ])("%s %s → %s", (role, name, expected) => {
    expect(siteStepNeedsPerson({ role, name, tag: "div" })).toBe(expected)
  })
})

it("is still an engine the submission gate can hold", () => {
  const engine = guardSiteEngine(
    new RemoteChromiumEngine("b1", { call: jest.fn() }),
    "s1",
    "remote-chromium",
    () => false
  )
  expect(isSubmissionGuardedEngine(engine)).toBe(true)
  expect(engine.backend).toBe("remote-chromium")
  expect(engine.recordings).toBeUndefined()
})
