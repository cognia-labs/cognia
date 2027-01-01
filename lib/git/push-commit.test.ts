const gitPush = jest.fn()
const gitPushTarget = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  gitPush: (...args: unknown[]) => gitPush(...args),
  gitPushTarget: (...args: unknown[]) => gitPushTarget(...args),
}))

import { pushCommit } from "./push-commit"

beforeEach(() => {
  jest.resetAllMocks()
  gitPushTarget.mockResolvedValue({ sourceOid: "abc", targetRef: "refs/heads/main" })
  gitPush.mockResolvedValue({ upToDate: false })
})

describe("pushCommit", () => {
  it("pushes to where the branch goes when it is still at the commit", async () => {
    await pushCommit("/r", { branch: "main", setUpstream: true, source: "abc", operationId: "op" })
    expect(gitPushTarget).toHaveBeenCalledWith("/r", { branch: "main", setUpstream: true })
    expect(gitPush).toHaveBeenCalledWith(
      "/r",
      expect.objectContaining({
        branch: "main",
        operationId: "op",
        target: { sourceOid: "abc", targetRef: "refs/heads/main" },
      })
    )
  })

  it("does not push what somebody else added to the branch", async () => {
    await expect(pushCommit("/r", { branch: "main", source: "old" })).rejects.toEqual({
      kind: "targetChanged",
    })
    expect(gitPush).not.toHaveBeenCalled()
  })

  it("goes by the target a person confirmed", async () => {
    const target = { sourceOid: "x" } as never
    await pushCommit("/r", { target, forceWithLease: true })
    expect(gitPushTarget).not.toHaveBeenCalled()
    expect(gitPush).toHaveBeenCalledWith("/r", expect.objectContaining({ target }))
  })
})
