import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { grantBrowserDomain } from "./browser-profiles"
import {
  coveringDomain,
  createBrowserSite,
  deleteKeptBrowserProfile,
  findProjectBrowserSite,
  getBrowserSite,
  listBrowserSites,
  listIndependentGrants,
  listKeptBrowserProfiles,
  recordBrowserProfileHome,
  recordBrowserSiteCheck,
  removeBrowserSiteRows,
  setBrowserSiteProject,
  updateBrowserSite,
  type CreateBrowserSiteInput,
} from "./browser-sites"
import { updateServiceConnectionStatus } from "./external-services"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
})

const input = (overrides: Partial<CreateBrowserSiteInput> = {}): CreateBrowserSiteInput => ({
  name: "Design",
  domains: ["design.example.com"],
  runtimeTargetId: "local",
  loginStartUrl: "https://design.example.com/login",
  allowUploads: false,
  ...overrides,
})

async function counts() {
  const db = getDb()
  return {
    profiles: await db.browserProfiles.count(),
    grants: await db.browserDomainGrants.count(),
    connections: await db.serviceConnections.count(),
  }
}

const ready = {
  state: "ready",
  readiness: {
    backend: "local-chromium",
    url: "https://design.example.com/home",
    proof: "page",
    checkedAt: "2027-01-02T00:00:00.000Z",
  },
} as const

describe("createBrowserSite", () => {
  it.each(["serviceConnections", "browserDomainGrants", "browserProfiles"] as const)(
    "leaves nothing behind when writing %s fails, and a retry succeeds",
    async (table) => {
      const method = table === "browserDomainGrants" ? "bulkPut" : "add"
      const target = getDb()[table] as unknown as Record<string, unknown>
      const spy = jest
        .spyOn(target as never, (table === "browserProfiles" ? "put" : method) as never)
        .mockRejectedValueOnce(new Error("quota exceeded") as never)
      await expect(createBrowserSite(input())).rejects.toThrow("quota exceeded")
      spy.mockRestore()
      expect(await counts()).toEqual({ profiles: 0, grants: 0, connections: 0 })

      await createBrowserSite(input())
      expect(await counts()).toEqual({ profiles: 1, grants: 1, connections: 1 })
    }
  )

  it("keeps sites with the same or a non-Latin name apart", async () => {
    const names = ["设计", "文档", "文档"]
    const sites = await Promise.all(names.map((name) => createBrowserSite(input({ name }))))
    expect(new Set(sites.map((site) => site.id)).size).toBe(3)
    expect(new Set(sites.map((site) => site.serviceId)).size).toBe(3)

    await updateServiceConnectionStatus(sites[1].id, "suspended")
    await removeBrowserSiteRows(sites[2].id, false)
    const left = await listBrowserSites()
    expect(left.map((site) => [site.accountLabel, site.status]).sort()).toEqual(
      [
        ["设计", "needs-auth"],
        ["文档", "suspended"],
      ].sort()
    )
  })

  it("lists saved sites that share one old service id", async () => {
    const site = await createBrowserSite(input())
    const old = (id: string) => ({ ...site, id, serviceId: "website:" })
    await getDb().serviceConnections.bulkPut([old("browser::a"), old("browser::b")])
    await getDb().serviceConnections.delete(site.id)
    expect((await listBrowserSites()).map((row) => row.id)).toEqual(["browser::a", "browser::b"])
  })
})

describe("removing a site", () => {
  it("removes its rows and leaves other connections and grants", async () => {
    const site = await createBrowserSite(input())
    const other = await createBrowserSite(input({ name: "Other" }))
    await grantBrowserDomain("project-1", "design.example.com")
    await getDb().capabilityGrants.bulkPut(
      [site, other].map(({ id }) => ({
        id: `grant-${id}`,
        connectionId: id,
        providerFingerprint: "fp",
        operationPatterns: ["*"],
        createdAt: "",
        updatedAt: "",
      }))
    )
    await removeBrowserSiteRows(site.id, false)

    expect(await listBrowserSites()).toHaveLength(1)
    expect(await counts()).toEqual({ profiles: 1, grants: 2, connections: 1 })
    expect((await getDb().capabilityGrants.toArray()).map((row) => row.connectionId)).toEqual([
      other.id,
    ])
    expect(await listKeptBrowserProfiles()).toEqual([])
  })

  it("keeps the browser data for a later site, which takes it over once", async () => {
    const site = await createBrowserSite(input())
    const home = { backend: "local-chromium" } as const
    await recordBrowserProfileHome(site.providerRef.profileId, home)
    await recordBrowserProfileHome(site.providerRef.profileId, home)
    await removeBrowserSiteRows(site.id, true)

    const [kept] = await listKeptBrowserProfiles()
    expect(kept).toMatchObject({ name: "Design", dataHomes: [home] })
    expect(await getDb().browserDomainGrants.count()).toBe(0)

    const next = await createBrowserSite(input({ name: "Again", keptProfileId: kept.id }))
    expect(next.providerRef.profileId).toBe(kept.id)
    expect(next.status).toBe("needs-auth")
    expect(await listKeptBrowserProfiles()).toEqual([])
    await expect(createBrowserSite(input({ keptProfileId: kept.id }))).rejects.toMatchObject({
      code: "profile-taken",
    })
    await deleteKeptBrowserProfile(kept.id)
    expect(await getDb().browserProfiles.count()).toBe(1)
  })

  it("shows what a half-written connection of an older version left, and clears it", async () => {
    await getDb().browserProfiles.add({
      id: "orphan",
      workspaceId: "external-service:browser:x",
      name: "X",
      createdAt: 1,
      updatedAt: 1,
    })
    await grantBrowserDomain("external-service:browser:x", "x.example.com")
    expect((await listKeptBrowserProfiles()).map((row) => row.id)).toEqual(["orphan"])
    await deleteKeptBrowserProfile("orphan")
    expect(await counts()).toEqual({ profiles: 0, grants: 0, connections: 0 })
  })
})

describe("projects", () => {
  it("finds the site of a project by domain and refuses a second one on it", async () => {
    const site = await createBrowserSite(input({ projectId: "p1" }))
    const other = await createBrowserSite(input({ name: "Other", domains: ["example.com"] }))
    const url = "https://design.example.com/a"
    expect((await findProjectBrowserSite("p1", url))?.id).toBe(site.id)
    expect(await findProjectBrowserSite("p2", url)).toBeUndefined()
    expect(await findProjectBrowserSite(undefined, url)).toBeUndefined()

    await expect(setBrowserSiteProject(other.id, "p1")).rejects.toMatchObject({
      code: "project-conflict",
      detail: "Design",
    })
    await setBrowserSiteProject(site.id, undefined)
    await setBrowserSiteProject(other.id, "p1")
    expect((await findProjectBrowserSite("p1", url))?.id).toBe(other.id)
  })

  it("covers subdomains but not a host that merely ends the same", async () => {
    const site = { providerRef: { allowedDomains: ["example.com", "a.example.com"] } }
    expect(coveringDomain(site, "https://x.a.example.com/")).toBe("a.example.com")
    expect(coveringDomain(site, "https://notexample.com/")).toBeNull()
    expect(coveringDomain(site, "about:blank")).toBeNull()
  })

  it("names only grants that do not come from a website", async () => {
    await createBrowserSite(input())
    await grantBrowserDomain("p9", "example.com")
    await grantBrowserDomain("p9", "elsewhere.com")
    expect(await listIndependentGrants(["design.example.com"])).toEqual([
      { workspaceId: "p9", domain: "example.com" },
    ])
  })
})

it("stores what a check saw, and keeps a paused site paused", async () => {
  const { id } = await createBrowserSite(input())
  expect(await recordBrowserSiteCheck(id, ready)).toMatchObject({
    status: "connected",
    providerRef: { readiness: ready.readiness },
  })
  expect(await recordBrowserSiteCheck(id, { state: "moved" })).toMatchObject({ status: "degraded" })
  await updateServiceConnectionStatus(id, "suspended")
  expect(await recordBrowserSiteCheck(id, { state: "signed-out" })).toMatchObject({
    status: "suspended",
    suspendedFromStatus: "needs-auth",
  })
  await removeBrowserSiteRows(id, false)
  await expect(recordBrowserSiteCheck(id, ready)).rejects.toMatchObject({ code: "not-found" })
  expect(await getBrowserSite(id)).toBeUndefined()
})

describe("changing what was entered", () => {
  const details = {
    name: "Design",
    domains: ["design.example.com"],
    loginStartUrl: "https://design.example.com/login",
    allowUploads: false,
  }

  it("keeps the sign-in when the addresses that proved it stay", async () => {
    const site = await createBrowserSite(input())
    await recordBrowserSiteCheck(site.id, ready)
    const changed = await updateBrowserSite(site.id, {
      ...details,
      name: "Design team",
      domains: ["design.example.com", "sso.example.org"],
      allowUploads: true,
    })
    expect(changed).toMatchObject({
      status: "connected",
      accountLabel: "Design team",
      providerRef: { allowUploads: true, readiness: ready.readiness },
    })
    expect(await getBrowserSite(site.id)).toEqual(changed)
    const grants = await getDb().browserDomainGrants.toArray()
    expect(grants.map((grant) => grant.domain).sort()).toEqual([
      "design.example.com",
      "sso.example.org",
    ])
    expect((await getDb().browserProfiles.toArray())[0].name).toBe("Design team")
  })

  it.each([
    [
      "another sign-in address",
      { loginStartUrl: "https://design.example.com/start" },
      "needs-auth",
    ],
    ["no sign-in address", { loginStartUrl: undefined }, "pending"],
    ["other domains", { domains: ["other.example.com"] }, "needs-auth"],
  ])("asks for a check again after %s", async (_what, over, status) => {
    const site = await createBrowserSite(input())
    await recordBrowserSiteCheck(site.id, ready)
    const changed = await updateBrowserSite(site.id, { ...details, ...over })
    expect(changed.status).toBe(status)
    expect(changed.providerRef.readiness).toBeUndefined()
  })

  it("does not resume a paused site", async () => {
    const site = await createBrowserSite(input())
    await recordBrowserSiteCheck(site.id, ready)
    await updateServiceConnectionStatus(site.id, "suspended")
    const changed = await updateBrowserSite(site.id, { ...details, domains: ["a.example.com"] })
    expect(changed).toMatchObject({ status: "suspended", suspendedFromStatus: "needs-auth" })
  })

  it("refuses a domain another site of the workspace covers, and changes nothing", async () => {
    await createBrowserSite(input({ domains: ["one.example.com"], projectId: "p" }))
    const site = await createBrowserSite(input({ projectId: "p" }))
    await expect(
      updateBrowserSite(site.id, { ...details, domains: ["one.example.com"] })
    ).rejects.toMatchObject({ code: "project-conflict" })
    expect(await getBrowserSite(site.id)).toEqual(site)
    expect(await getDb().browserDomainGrants.count()).toBe(2)
  })
})
