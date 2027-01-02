import type { BrowserEngine } from "@/lib/browser/agent-engine"
import type { BrowserSite } from "@/lib/db/browser-sites"
import { checkSiteSignIn, sitePageUrl } from "./site-check"

interface Page {
  /** Where the address ends up. */
  lands?: string
  status?: number
  password?: boolean
  link?: string
}

function fakeEngine(pages: Record<string, Page>) {
  let at = ""
  const visited: string[] = []
  const page = () => pages[sitePageUrl(at)] ?? {}
  const engine = {
    navigate: async (url: string) => {
      visited.push(url)
      const landed = pages[sitePageUrl(url)]?.lands ?? url
      at = landed
    },
    waitForLoad: async () => ({ ok: !at.includes("slow"), timedOut: at.includes("slow") }),
    waitForNetworkIdle: async () => ({ ok: false, timedOut: true }),
    getPage: async () => ({ url: at, title: "" }),
    readNetwork: async () => [{ url: at, method: "GET", status: page().status ?? 200, ok: true }],
    snapshot: async () => ({
      nodes: [
        ...(page().password ? [{ role: "textbox", name: "Password", secret: true }] : []),
        ...(page().link ? [{ role: "link", name: page().link }] : []),
      ],
    }),
  } as unknown as BrowserEngine
  return { engine, visited }
}

function site(ref: Partial<BrowserSite["providerRef"]> = {}): BrowserSite {
  return {
    providerRef: {
      kind: "browser",
      allowedDomains: ["example.com"],
      loginStartUrl: "https://example.com/login",
      ...ref,
    },
  } as BrowserSite
}

const LOGIN = "https://example.com/login"
const HOME = "https://example.com/home"
const check = (pages: Record<string, Page>, row = site(), signedInUrl?: string) => {
  const { engine, visited } = fakeEngine(pages)
  return checkSiteSignIn(row, engine, "local-chromium", signedInUrl).then((result) => ({
    result,
    visited,
  }))
}

describe("a site with a sign-in page", () => {
  it("is ready when the sign-in page sends the visitor on", async () => {
    const { result } = await check({ [LOGIN]: { lands: `${HOME}?token=secret#x` } })
    expect(result).toMatchObject({
      state: "ready",
      readiness: { proof: "login-redirect", url: HOME, backend: "local-chromium" },
    })
  })

  it.each<[string, Record<string, Page>, string | undefined]>([
    ["the sign-in page stays", { [LOGIN]: { password: true } }, undefined],
    ["the person never left it", { [LOGIN]: { password: true } }, LOGIN],
    [
      "the home page is the public one",
      { [LOGIN]: { password: true }, "https://example.com/": { link: "Sign in" } },
      "https://example.com/",
    ],
    ["the page behind it goes back to signing in", { [LOGIN]: {}, [HOME]: { lands: LOGIN } }, HOME],
    [
      "another step of signing in is next",
      { [LOGIN]: { lands: `${LOGIN}/identifier` } },
      undefined,
    ],
    ["an identity provider asks", { [LOGIN]: { lands: "https://idp.test/start" } }, undefined],
    ["the page refuses the visitor", { [LOGIN]: {}, [HOME]: { status: 403 } }, HOME],
  ])("is signed out when %s", async (_why, pages, signedInUrl) => {
    expect((await check(pages, site(), signedInUrl)).result).toEqual({ state: "signed-out" })
  })

  it("falls back to the page the person was on when the sign-in page is shown to everyone", async () => {
    const pages = { [LOGIN]: { password: true }, [HOME]: {} }
    const first = await check(pages, site(), `${HOME}?session=abc`)
    expect(first.result).toMatchObject({ state: "ready", readiness: { proof: "page", url: HOME } })
    expect(first.visited).toEqual([LOGIN, HOME])

    const readiness = {
      backend: "local-chromium",
      url: HOME,
      proof: "page",
      checkedAt: "",
    } as const
    const again = await check(pages, site({ readiness }))
    expect(again.visited).toEqual([HOME])
    expect(again.result.state).toBe("ready")
    const moved = { ...pages, [HOME]: { lands: "https://example.com/welcome" } }
    expect((await check(moved, site({ readiness }))).result).toEqual({ state: "moved" })
  })

  it("does not trust a sign-in that the other browser holds", async () => {
    const readiness = {
      backend: "remote-chromium",
      url: HOME,
      proof: "page",
      checkedAt: "",
    } as const
    const { result } = await check({ [LOGIN]: { password: true }, [HOME]: {} }, site({ readiness }))
    expect(result).toEqual({ state: "signed-out" })
  })
})

it("checks a site without a sign-in by opening it", async () => {
  const open = site({ loginStartUrl: undefined })
  expect((await check({}, open)).result).toMatchObject({
    state: "ready",
    readiness: { url: "https://example.com/" },
  })
  const parked = { "https://example.com/": { lands: "https://parking.test/" } }
  expect((await check(parked, open)).result).toEqual({ state: "moved" })
})

it.each<[string, Record<string, Page>, string]>([
  ["the site answers with an error", { [LOGIN]: { status: 502 } }, "the site answered 502"],
  ["the page never loads", { [LOGIN]: { lands: "https://example.com/slow" } }, "finish loading"],
  ["the browser shows its own page", { [LOGIN]: { lands: "chrome-error://x/" } }, "error page"],
])("says nothing about the sign-in when %s", async (_why, pages, reason) => {
  await expect(check(pages)).rejects.toMatchObject({
    code: "unreachable",
    message: expect.stringContaining(reason),
  })
})
