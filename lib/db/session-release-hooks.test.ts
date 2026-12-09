import {
  __resetSessionReleaseHooksForTesting,
  registerSessionReleaseHook,
  runSessionReleaseHooks,
} from "./session-release-hooks"

describe("session release hooks", () => {
  afterEach(() => {
    __resetSessionReleaseHooksForTesting()
  })

  it("invokes registered hooks in order and supports unsubscribing", async () => {
    const calls: string[] = []
    const unsubFirst = registerSessionReleaseHook(async (id) => {
      calls.push(`first:${id}`)
    })
    registerSessionReleaseHook((id) => {
      calls.push(`second:${id}`)
    })

    await runSessionReleaseHooks("s_1")
    expect(calls).toEqual(["first:s_1", "second:s_1"])

    unsubFirst()
    await runSessionReleaseHooks("s_2")
    expect(calls).toEqual(["first:s_1", "second:s_1", "second:s_2"])
  })

  it("propagates hook errors so deletion retry logic observes failures", async () => {
    registerSessionReleaseHook(async () => {
      throw new Error("sandbox release failed")
    })
    await expect(runSessionReleaseHooks("s_err")).rejects.toThrow("sandbox release failed")
  })
})
