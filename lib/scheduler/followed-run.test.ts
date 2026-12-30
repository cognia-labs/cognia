import { followedRunHost, provideFollowedRunHost } from "./followed-run"

describe("followedRunHost", () => {
  it("finds the handle by the execution's own signal only", async () => {
    const execution = new AbortController()
    const release = jest.fn()
    const host = { runId: "run-1", follow: jest.fn(async () => true), park: () => release }
    provideFollowedRunHost(execution.signal, host)

    expect(followedRunHost(execution.signal)).toBe(host)
    expect(followedRunHost(new AbortController().signal).runId).toBeUndefined()
  })

  it("records nothing outside a scheduler, so the caller keeps its run to itself", async () => {
    const host = followedRunHost(new AbortController().signal)
    expect(host.reserve).toBeUndefined()
    await expect(host.follow("run-1")).resolves.toBe(false)
    expect(host.park()()).toBeUndefined()
  })
})
