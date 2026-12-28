const trusted = new Set<string>()
/** The grant id the Host reports for a trusted folder (absent: no entry, enforcement off). */
const grants = new Map<string, string>()
jest.mock("@/lib/workspace/host-trust", () => ({
  getHostTrustStatus: async (path: string) => ({
    path,
    canonical: path,
    root: path,
    enforce: true,
    restricted: !trusted.has(path),
    ...(grants.has(path) ? { grant: grants.get(path) } : {}),
  }),
}))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  approvalKey,
  approveEnvironmentDeclaration,
  approveWorkspaceConfig,
  forgetWorkspaceApprovals,
  getApprovedWorkspaceConfig,
  getWorkspaceApproval,
  recordSeededDeclarations,
  revokeEnvironmentApproval,
  updateWorkspaceApproval,
  withdrawWorkspaceConfigApproval,
} from "./approvals"

const DIGEST = "a".repeat(64)
const IMAGE_DIGEST = `sha256:${"b".repeat(64)}`
const environment = {
  declarationDigest: DIGEST,
  file: "devcontainer" as const,
  path: ".devcontainer/devcontainer.json",
  resolvedImage: { registry: "ghcr.io", repository: "acme/dev", digest: IMAGE_DIGEST },
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  trusted.clear()
  grants.clear()
  await getDb().workspaceApprovals.clear()
})
afterAll(dbFixture.dispose)

describe("workspace approvals", () => {
  it("keys a root by its path without trailing separators", () => {
    expect(approvalKey(" /repo/ ")).toBe("/repo")
    expect(approvalKey("C:\\repo\\")).toBe("C:\\repo")
    expect(approvalKey("/")).toBe("/")
  })

  it("refuses every approval inside a folder the Host does not trust", async () => {
    await expect(approveWorkspaceConfig("/repo", "d1")).resolves.toBe(false)
    await expect(approveEnvironmentDeclaration("/repo", environment)).resolves.toBe(false)
    await expect(recordSeededDeclarations("/repo", ["cap:x:y"])).resolves.toBe(false)
    expect(await getDb().workspaceApprovals.count()).toBe(0)
  })

  it("keeps every approval when another is recorded (T02)", async () => {
    trusted.add("/repo")
    await approveWorkspaceConfig("/repo", "d1", { schemaVersion: 1 } as never)
    await approveEnvironmentDeclaration("/repo", environment)
    await recordSeededDeclarations("/repo", ["root:docs"])
    // Approving the configuration again replaces only its own fields.
    await approveWorkspaceConfig("/repo", "d2")
    const row = await getWorkspaceApproval("/repo")
    expect(row).toMatchObject({
      path: "/repo",
      approvedConfigDigest: "d2",
      approvedEnvironment: { declarationDigest: DIGEST },
      seededDeclarations: ["root:docs"],
    })
    // Recorded without content: the older copy goes with the older digest.
    expect(row?.approvedConfig).toBeUndefined()
  })

  it("hides approvals while the Host does not trust the folder", async () => {
    trusted.add("/repo")
    await approveWorkspaceConfig("/repo", "d1", { schemaVersion: 1 } as never)
    expect(await getApprovedWorkspaceConfig("/repo")).toEqual({ schemaVersion: 1 })
    // Revoked by the CLI or another device: nothing here was told.
    trusted.delete("/repo")
    expect(await getWorkspaceApproval("/repo")).toBeUndefined()
    expect(await getApprovedWorkspaceConfig("/repo")).toBeUndefined()
  })

  it("refuses an environment approval whose image is not pinned to a digest", async () => {
    trusted.add("/repo")
    await expect(
      approveEnvironmentDeclaration("/repo", {
        ...environment,
        resolvedImage: { ...environment.resolvedImage, digest: "latest" },
      })
    ).resolves.toBe(false)
    await expect(
      approveEnvironmentDeclaration("/repo", { ...environment, declarationDigest: "short" })
    ).resolves.toBe(false)
  })

  it("withdraws the environment approval alone, trusted or not", async () => {
    trusted.add("/repo")
    await approveWorkspaceConfig("/repo", "d1")
    await approveEnvironmentDeclaration("/repo", environment)
    trusted.delete("/repo")
    await expect(revokeEnvironmentApproval("/repo")).resolves.toBe(true)
    await expect(revokeEnvironmentApproval("/repo")).resolves.toBe(false)
    const row = await getDb().workspaceApprovals.get("/repo")
    expect(row?.approvedEnvironment).toBeUndefined()
    expect(row?.approvedConfigDigest).toBe("d1")
  })

  it("takes a configuration approval back to the one before it, keeping the others", async () => {
    trusted.add("/repo")
    await approveEnvironmentDeclaration("/repo", environment)
    await approveWorkspaceConfig("/repo", "d2")
    await withdrawWorkspaceConfigApproval("/repo", { digest: "d1" })
    const row = await getWorkspaceApproval("/repo")
    expect(row).toMatchObject({
      approvedConfigDigest: "d1",
      approvedEnvironment: { declarationDigest: DIGEST },
    })

    await withdrawWorkspaceConfigApproval("/repo")
    expect(await getWorkspaceApproval("/repo")).not.toHaveProperty("approvedConfigDigest")
    expect((await getWorkspaceApproval("/repo"))?.approvedEnvironment).toBeDefined()
  })

  it("forgets a root's approvals when its trust is withdrawn here", async () => {
    trusted.add("/repo")
    await approveWorkspaceConfig("/repo", "d1")
    await forgetWorkspaceApprovals("/repo/")
    expect(await getDb().workspaceApprovals.get("/repo")).toBeUndefined()
  })

  it("keeps approvals void after trust is withdrawn and granted again, wherever they were recorded (B14)", async () => {
    // Two workspace roots inside one trusted repository, under its grant g1.
    for (const root of ["/repo", "/repo/packages/app"]) {
      trusted.add(root)
      grants.set(root, "g1")
    }
    await approveWorkspaceConfig("/repo/packages/app", "d1", { schemaVersion: 1 } as never)
    await approveEnvironmentDeclaration("/repo/packages/app", environment)
    expect(await getWorkspaceApproval("/repo/packages/app")).toBeDefined()
    // Revoked (here only `/repo` was forgotten, or by the CLI: nothing here was told)…
    for (const root of ["/repo", "/repo/packages/app"]) trusted.delete(root)
    expect(await getWorkspaceApproval("/repo/packages/app")).toBeUndefined()
    // …and trusted again: a new grant, so the same content is not approved yet.
    for (const root of ["/repo", "/repo/packages/app"]) {
      trusted.add(root)
      grants.set(root, "g2")
    }
    expect(await getWorkspaceApproval("/repo/packages/app")).toBeUndefined()
    expect(await getApprovedWorkspaceConfig("/repo/packages/app")).toBeUndefined()
    // A fresh approval starts a new row: the old environment approval stays dead.
    await approveWorkspaceConfig("/repo/packages/app", "d1")
    const row = await getWorkspaceApproval("/repo/packages/app")
    expect(row).toMatchObject({ approvedConfigDigest: "d1" })
    expect(row?.approvedEnvironment).toBeUndefined()
    expect(await getDb().workspaceApprovals.get("/repo/packages/app")).toMatchObject({
      trustGrant: "g2",
    })
  })

  it("keeps approvals made with enforcement off unbound, and void once a grant decides", async () => {
    trusted.add("/repo")
    await approveWorkspaceConfig("/repo", "d1")
    expect(await getWorkspaceApproval("/repo")).toMatchObject({ approvedConfigDigest: "d1" })
    expect(await getDb().workspaceApprovals.get("/repo")).not.toHaveProperty("trustGrant")
    grants.set("/repo", "g1")
    expect(await getWorkspaceApproval("/repo")).toBeUndefined()
  })

  it("lets a caller merge its own fields, or write nothing", async () => {
    trusted.add("/repo")
    type Extended = { path: string; extra?: number }
    await expect(
      updateWorkspaceApproval<Extended>("/repo", (row) => ({ ...row, extra: 1 }))
    ).resolves.toBe(true)
    await expect(updateWorkspaceApproval("/repo", () => null)).resolves.toBe(false)
    expect(await getDb().workspaceApprovals.get("/repo")).toMatchObject({ extra: 1 })
  })
})
