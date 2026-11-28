const grantHostTrust = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
const revokeHostTrust = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
jest.mock("./host-trust", () => ({
  grantHostTrust: (...args: unknown[]) => grantHostTrust(...args),
  revokeHostTrust: (...args: unknown[]) => revokeHostTrust(...args),
}))
const forgetWorkspaceApprovals = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/workspace/approvals", () => ({
  forgetWorkspaceApprovals: (...args: unknown[]) => forgetWorkspaceApprovals(...args),
}))

import { revokeWorkspaceRoot, trustWorkspaceRoot } from "./trust-actions"

beforeEach(() => jest.clearAllMocks())

it("trusts a folder through the Host", async () => {
  grantHostTrust.mockResolvedValueOnce({ restricted: false })
  await expect(trustWorkspaceRoot("/repo/src")).resolves.toEqual({ restricted: false })
  expect(grantHostTrust).toHaveBeenCalledWith("/repo/src")
  expect(forgetWorkspaceApprovals).not.toHaveBeenCalled()
})

it("forgets the approvals under the folder and every entry the Host removed", async () => {
  revokeHostTrust.mockResolvedValueOnce({
    removed: ["/repo", "/work"],
    status: { path: "/repo/src", root: "/repo", restricted: true },
  })
  await revokeWorkspaceRoot("/repo/src")
  expect(forgetWorkspaceApprovals.mock.calls.map(([root]) => root).sort()).toEqual([
    "/repo",
    "/repo/src",
    "/work",
  ])
})

it("forgets nothing when the Host refuses the revocation", async () => {
  revokeHostTrust.mockRejectedValueOnce(new Error("trusted-folders.json cannot be used"))
  await expect(revokeWorkspaceRoot("/repo")).rejects.toThrow(/cannot be used/)
  expect(forgetWorkspaceApprovals).not.toHaveBeenCalled()
})
