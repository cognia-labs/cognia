import { isWorkspaceRestricted, resolveWorkspaceTrustForSend } from "./trust-gate"
import * as hostTrust from "@/lib/workspace/host-trust"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

jest.mock("@/lib/workspace/host-trust")
const host = hostTrust as jest.Mocked<typeof hostTrust>

const project = (paths: string[]): Project =>
  ({
    id: "p",
    name: "P",
    roots: paths.map((p, i) => ({ id: `r${i}`, path: p, isPrimary: i === 0 })),
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastAccessedAt: new Date(),
  }) as Project

const status = (path: string, restricted: boolean, enforce = true) => ({
  path,
  canonical: path,
  root: path,
  enforce,
  restricted,
})

beforeEach(() => {
  host.getHostTrustStatus.mockImplementation(async (p) => status(p, true))
})

it("returns false for a null project or a rootless workspace, asking nobody", async () => {
  expect(await isWorkspaceRestricted(null)).toBe(false)
  expect(await isWorkspaceRestricted(project([]))).toBe(false)
  expect(host.getHostTrustStatus).not.toHaveBeenCalled()
})

it("returns true when the Host restricts any root", async () => {
  host.getHostTrustStatus.mockImplementation(async (p) => status(p, p !== "/a"))
  expect(await isWorkspaceRestricted(project(["/a", "/b"]))).toBe(true)
})

it("returns false when the Host lets every root run", async () => {
  host.getHostTrustStatus.mockImplementation(async (p) => status(p, false))
  expect(await isWorkspaceRestricted(project(["/a", "/b"]))).toBe(false)
})

it("follows the Host's enforcement switch: off lets every root run (D23)", async () => {
  host.getHostTrustStatus.mockImplementation(async (p) => status(p, false, false))
  await expect(resolveWorkspaceTrustForSend(project(["/a"]))).resolves.toEqual({
    restricted: false,
    trustedRoots: ["/a"],
    untrustedRoots: [],
  })
})

it("has no client-side bypass: a Host that cannot answer restricts (T01)", async () => {
  host.getHostTrustStatus.mockImplementation(async (p) => ({
    ...status(p, true),
    error: "no Host",
  }))
  await expect(resolveWorkspaceTrustForSend(project(["/a"]))).resolves.toEqual({
    restricted: true,
    trustedRoots: [],
    untrustedRoots: ["/a"],
  })
})

it("names the restricted roots, primary first, and mints no trusted roots then", async () => {
  host.getHostTrustStatus.mockImplementation(async (p) => status(p, p !== "/b"))
  await expect(resolveWorkspaceTrustForSend(project(["/a", "/b", "/c"]))).resolves.toEqual({
    restricted: true,
    trustedRoots: [],
    untrustedRoots: ["/a", "/c"],
  })
})
