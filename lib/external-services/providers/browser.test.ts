import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { BrowserSiteError, getBrowserSite, recordBrowserSiteCheck } from "@/lib/db/browser-sites"

const closeSiteSession = jest.fn(async (_id: string) => undefined)
const eraseSiteProfileData = jest.fn(async (_profileId: string, _caller?: unknown) => undefined)
jest.mock("@/lib/browser/site-session", () => ({
  closeSiteSession: (id: string) => closeSiteSession(id),
  eraseSiteProfileData: (profileId: string, caller?: unknown) =>
    eraseSiteProfileData(profileId, caller),
}))

import {
  connectBrowserSite,
  deleteKeptBrowserData,
  editBrowserSite,
  removeBrowserSite,
  setBrowserSitePaused,
} from "./browser"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restore()
})

const connect = (over: Partial<Parameters<typeof connectBrowserSite>[0]> = {}) =>
  connectBrowserSite({
    name: " Example Admin ",
    domains: ["example.com", " https://example.com/path ", ""],
    runtimeTargetId: "local",
    loginStartUrl: " https://example.com/login ",
    ...over,
  })

describe("connecting a website", () => {
  it("stores a normalized site that is not usable yet", async () => {
    const site = await connect()
    expect(site).toMatchObject({
      accountLabel: "Example Admin",
      status: "needs-auth",
      providerRef: {
        kind: "browser",
        workspaceId: `external-service:${site.id}`,
        allowedDomains: ["example.com"],
        loginStartUrl: "https://example.com/login",
        allowUploads: false,
      },
    })
    expect(await getBrowserSite(site.id)).toEqual(site)
  })

  it.each<[string, Parameters<typeof connect>[0], string, string]>([
    ["no name", { name: "  " }, "name-required", ""],
    ["no domain", { domains: [" ", ""] }, "domain-required", ""],
    ["an address on this network", { domains: ["localhost"] }, "domain-invalid", "localhost"],
    [
      "a sign-in page elsewhere",
      { loginStartUrl: "https://evil.test/" },
      "login-outside-domains",
      "evil.test",
    ],
    [
      "a look-alike host",
      { loginStartUrl: "https://notexample.com/" },
      "login-outside-domains",
      "notexample.com",
    ],
    [
      "a script address",
      { loginStartUrl: "javascript:alert(1)" },
      "login-invalid",
      "javascript:alert(1)",
    ],
    [
      "a password in the address",
      { loginStartUrl: "https://a:b@example.com/" },
      "login-invalid",
      "https://a:b@example.com/",
    ],
  ])("refuses %s and writes nothing", async (_what, over, code, detail) => {
    await expect(connect(over)).rejects.toMatchObject({ code, detail })
    expect(await getDb().browserProfiles.count()).toBe(0)
    expect(await getDb().browserDomainGrants.count()).toBe(0)
  })
})

it("edits with the same rules, and closes the browser that has the old domains", async () => {
  const site = await connect()
  const details = { name: "Example", domains: ["example.com", "https://sso.test/x"] }
  const changed = await editBrowserSite(site.id, details)
  expect(changed.providerRef.allowedDomains).toEqual(["example.com", "sso.test"])
  expect(closeSiteSession).toHaveBeenCalledWith(site.id)
  await expect(editBrowserSite(site.id, { ...details, domains: [] })).rejects.toMatchObject({
    code: "domain-required",
  })
  expect(await getBrowserSite(site.id)).toEqual(changed)
})

it("closes the browser on a pause, and asks for a check again after it", async () => {
  const site = await connect()
  await setBrowserSitePaused(site.id, true)
  expect((await getBrowserSite(site.id))!.status).toBe("suspended")
  // What a check finds while it is paused does not start it again.
  await recordBrowserSiteCheck(site.id, {
    state: "ready",
    readiness: {
      backend: "local-chromium",
      url: "https://example.com/",
      proof: "login-redirect",
      checkedAt: "2027-01-02T00:00:00.000Z",
    },
  })
  expect((await getBrowserSite(site.id))!.status).toBe("suspended")
  await setBrowserSitePaused(site.id, false)
  expect((await getBrowserSite(site.id))!.status).toBe("connected")
  expect(closeSiteSession).toHaveBeenCalledTimes(2)
})

describe("removing a website", () => {
  it("closes its browser, erases its data, then removes its rows and no others", async () => {
    const site = await connect()
    const other = await connect({ name: "Other" })
    const caller = { call: jest.fn() }
    eraseSiteProfileData.mockImplementationOnce(async () => {
      expect(closeSiteSession).toHaveBeenCalledWith(site.id)
      expect(await getBrowserSite(site.id)).toBeDefined()
      return undefined
    })
    await removeBrowserSite(site.id, { keepData: false, caller })
    expect(eraseSiteProfileData).toHaveBeenCalledWith(site.providerRef.profileId, caller)
    expect(await getBrowserSite(site.id)).toBeUndefined()
    expect(await getBrowserSite(other.id)).toEqual(other)
    expect(await getDb().browserProfiles.toCollection().primaryKeys()).toEqual([
      other.providerRef.profileId,
    ])
    expect(await getDb().browserDomainGrants.count()).toBe(1)
  })

  it("keeps the site when its data cannot be erased, so it can be tried again", async () => {
    const site = await connect()
    eraseSiteProfileData.mockRejectedValueOnce(new BrowserSiteError("data-in-use", "open"))
    await expect(removeBrowserSite(site.id, { keepData: false })).rejects.toMatchObject({
      code: "data-in-use",
    })
    expect(await getBrowserSite(site.id)).toEqual(site)
    await removeBrowserSite(site.id, { keepData: false })
    expect(await getBrowserSite(site.id)).toBeUndefined()
  })

  it("leaves the browser data for a later website, or for deleting on its own", async () => {
    const site = await connect()
    await removeBrowserSite(site.id, { keepData: true })
    expect(eraseSiteProfileData).not.toHaveBeenCalled()
    const again = await connect({ name: "Again", keptProfileId: site.providerRef.profileId })
    expect(again.providerRef.profileId).toBe(site.providerRef.profileId)
    expect(again.status).toBe("needs-auth")

    await removeBrowserSite(again.id, { keepData: true })
    await deleteKeptBrowserData(site.providerRef.profileId)
    expect(eraseSiteProfileData).toHaveBeenCalledWith(site.providerRef.profileId, undefined)
    expect(await getDb().browserProfiles.count()).toBe(0)
  })

  it("does nothing for a site that is already gone", async () => {
    await expect(removeBrowserSite("gone", { keepData: false })).resolves.toBeUndefined()
    expect(eraseSiteProfileData).not.toHaveBeenCalled()
  })
})
