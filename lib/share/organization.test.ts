import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedLinkByCode, recordSharedLink } from "@/lib/db/shared-links"
import {
  listOrganizationShares,
  resolveOrganizationShareEndpoint,
  revokeOrganizationShare,
} from "./organization"

const mockContext = jest.fn()
const mockSettings = jest.fn()
const mockRequest = jest.fn()
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: () => mockContext(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: () => mockSettings() }))
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
const shareUrl = "https://team.example"
const context = {
  localAccountId: "local",
  orgId: "acme",
  userId: "ada",
  client: { baseUrl: shareUrl + "/collab", requestShare: mockRequest },
}

beforeEach(async () => {
  await fixture.restore()
  await getDb().sharedLinks.clear()
  mockContext.mockResolvedValue(context)
  mockRequest.mockReset()
  mockSettings.mockResolvedValue({ shareUrl })
})

it("keeps organization mode opt-in and tied to the original account, organization and service", async () => {
  mockContext.mockResolvedValueOnce(null)
  expect(await resolveOrganizationShareEndpoint()).toBeNull()
  mockSettings.mockResolvedValueOnce({ shareUrl: "https://another.example" })
  expect(await resolveOrganizationShareEndpoint()).toBeNull()
  const endpoint = await resolveOrganizationShareEndpoint()
  expect(endpoint).toMatchObject({
    baseUrl: shareUrl,
    uploadSecret: "",
    organization: { orgId: "acme" },
  })
  mockContext.mockResolvedValueOnce({ ...context, orgId: "new" })
  await expect(listOrganizationShares(endpoint!)).rejects.toThrow()
  mockSettings.mockResolvedValueOnce({ shareUrl: "https://new.example" })
  await expect(listOrganizationShares(endpoint!)).rejects.toThrow()
  expect(mockRequest).not.toHaveBeenCalled()
})
it("preserves opaque continuation, creator and partial index failures without disclosing owner keys", async () => {
  const endpoint = (await resolveOrganizationShareEndpoint())!
  const share = { code: "alpha", viewCount: 2, createdAt: 1234, creatorUserId: "ada" }
  mockRequest.mockResolvedValueOnce(
    Response.json({
      shares: [{ ...share, ownerToken: "hidden" }],
      nextCursor: "b",
      partial: true,
      failedCodes: ["beta"],
    })
  )
  await expect(listOrganizationShares(endpoint, "a?+")).resolves.toEqual({
    shares: [share],
    nextCursor: "b",
    partial: true,
    failedCodes: ["beta"],
  })
  expect(mockRequest.mock.calls[0][2]).toBe("/v1/orgs/acme/shares?limit=50&cursor=a%3F%2B")
  mockRequest.mockResolvedValueOnce(Response.json({ shares: [], nextCursor: "b" }))
  await expect(listOrganizationShares(endpoint, "b")).rejects.toThrow()
})
it("only reconciles matching organization rows after an explicit server acknowledgement", async () => {
  const endpoint = (await resolveOrganizationShareEndpoint())!
  for (const [code, orgId] of [
    ["alpha", "acme"],
    ["beta", "other"],
    ["personal", undefined],
  ] as const) {
    await recordSharedLink({
      code,
      orgId,
      url: shareUrl + "/share/view?c=" + code,
      kind: "usage-card",
      createdAt: 1,
      burnAfterRead: false,
      hasPassphrase: false,
    })
  }
  mockRequest.mockResolvedValueOnce(new Response("not found", { status: 404 }))
  await expect(revokeOrganizationShare(endpoint, "alpha")).rejects.toThrow()
  expect((await getSharedLinkByCode("alpha"))?.revoked).toBe(false)
  for (const code of ["alpha", "beta", "personal"]) {
    mockRequest.mockResolvedValueOnce(Response.json({ ok: true }))
    await revokeOrganizationShare(endpoint, code)
    expect((await getSharedLinkByCode(code))?.revoked).toBe(code === "alpha")
  }
})
