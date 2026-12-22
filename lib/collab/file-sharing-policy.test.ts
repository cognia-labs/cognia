import { CollabConflictError, CollabError, type CollabFileSharingPolicy } from "./client"
import {
  invalidateOrgFileSharingPolicy,
  onOrgFileSharingPolicyChange,
  forgetOrgFileSharingPolicies,
  getOrgFileSharingPolicy,
  saveOrgFileSharingPolicy,
} from "./file-sharing-policy"

function policy(revision: number, allowPublicSnapshots = true): CollabFileSharingPolicy {
  return {
    allowPublicSnapshots,
    allowLiveGrants: true,
    allowProtocolCredentials: false,
    allowLiveWrite: false,
    allowAgentSharing: false,
    maxSnapshotTtlSeconds: 2_592_000,
    maxLiveTtlSeconds: 604_800,
    revision,
  }
}

function context(overrides: { orgId?: string; localAccountId?: string; baseUrl?: string } = {}) {
  return {
    orgId: overrides.orgId ?? "org_a",
    localAccountId: overrides.localAccountId ?? "acct",
    client: {
      baseUrl: overrides.baseUrl ?? "https://collab.example",
      getFileSharingPolicy: jest.fn(async () => policy(1)),
      putFileSharingPolicy: jest.fn(async (_org: string, input: { baseRevision: number }) =>
        policy(input.baseRevision + 1, false)
      ),
    },
  }
}

beforeEach(() => forgetOrgFileSharingPolicies())

describe("getOrgFileSharingPolicy", () => {
  it("caches per endpoint, account and org", async () => {
    const a = context()
    expect(await getOrgFileSharingPolicy(a)).toEqual(policy(1))
    await getOrgFileSharingPolicy(a)
    expect(a.client.getFileSharingPolicy).toHaveBeenCalledTimes(1)

    for (const other of [
      context({ orgId: "org_b" }),
      context({ localAccountId: "other" }),
      context({ baseUrl: "https://elsewhere.example" }),
    ]) {
      await getOrgFileSharingPolicy(other)
      expect(other.client.getFileSharingPolicy).toHaveBeenCalledTimes(1)
    }
  })

  it("refetches when the server has a newer revision or on request", async () => {
    const a = context()
    await getOrgFileSharingPolicy(a)
    a.client.getFileSharingPolicy.mockResolvedValueOnce(policy(3, false))
    expect(await getOrgFileSharingPolicy(a, { minRevision: 3 })).toEqual(policy(3, false))
    await getOrgFileSharingPolicy(a, { minRevision: 2 })
    expect(a.client.getFileSharingPolicy).toHaveBeenCalledTimes(2)
    await getOrgFileSharingPolicy(a, { refresh: true })
    expect(a.client.getFileSharingPolicy).toHaveBeenCalledTimes(3)
  })
})

describe("saveOrgFileSharingPolicy", () => {
  it("saves over the base revision and caches the result", async () => {
    const a = context()
    const { revision: _revision, ...settings } = policy(0, false)
    const saved = await saveOrgFileSharingPolicy(a, settings, 1)
    expect(saved.revision).toBe(2)
    expect(a.client.putFileSharingPolicy).toHaveBeenCalledWith("org_a", {
      ...settings,
      baseRevision: 1,
    })
    expect(await getOrgFileSharingPolicy(a)).toBe(saved)
    expect(a.client.getFileSharingPolicy).not.toHaveBeenCalled()
  })

  it("drops the cache on a conflict so the next read is fresh", async () => {
    const a = context()
    await getOrgFileSharingPolicy(a)
    a.client.putFileSharingPolicy.mockRejectedValueOnce(
      new CollabConflictError("conflict", policy(5))
    )
    const { revision: _revision, ...settings } = policy(0)
    await expect(saveOrgFileSharingPolicy(a, settings, 1)).rejects.toBeInstanceOf(
      CollabConflictError
    )
    await getOrgFileSharingPolicy(a)
    expect(a.client.getFileSharingPolicy).toHaveBeenCalledTimes(2)
  })
})

describe("an outage while a fresh read is asked for", () => {
  afterEach(() => jest.useRealTimers())

  it("keeps the last confirmed policy for the grace period only", async () => {
    jest.useFakeTimers()
    const a = context()
    await getOrgFileSharingPolicy(a)
    a.client.getFileSharingPolicy.mockRejectedValue(new TypeError("fetch failed"))
    const read = () => getOrgFileSharingPolicy(a, { refresh: true, staleOnOutageMs: 1_000 })
    await expect(getOrgFileSharingPolicy(a, { refresh: true })).rejects.toThrow("fetch failed")
    jest.setSystemTime(Date.now() + 1_000)
    await expect(read()).resolves.toEqual(policy(1))
    // An answer from the cache does not renew it.
    jest.setSystemTime(Date.now() + 1)
    await expect(read()).rejects.toThrow("fetch failed")
  })

  it("treats a server error as an outage and a refusal as an answer", async () => {
    const a = context()
    await getOrgFileSharingPolicy(a)
    const read = () => getOrgFileSharingPolicy(a, { refresh: true, staleOnOutageMs: 60_000 })
    a.client.getFileSharingPolicy.mockRejectedValueOnce(new CollabError(503, "down"))
    await expect(read()).resolves.toEqual(policy(1))
    a.client.getFileSharingPolicy.mockRejectedValueOnce(new CollabError(403, "left the org"))
    await expect(read()).rejects.toThrow("left the org")
  })
})

describe("invalidateOrgFileSharingPolicy", () => {
  const target = { localAccountId: "acct", orgId: "org_a" }

  it("drops the held policy and tells listeners, for that org only", async () => {
    const [a, b] = [context(), context({ orgId: "org_b" })]
    await getOrgFileSharingPolicy(a)
    await getOrgFileSharingPolicy(b)
    const heard = jest.fn()
    const stop = onOrgFileSharingPolicyChange(heard)
    invalidateOrgFileSharingPolicy(target, 2)
    expect(heard).toHaveBeenCalledTimes(1)
    // The policy is known to have changed: an outage must not bring it back.
    a.client.getFileSharingPolicy.mockRejectedValueOnce(new TypeError("fetch failed"))
    await expect(getOrgFileSharingPolicy(a, { staleOnOutageMs: 60_000 })).rejects.toThrow()
    await getOrgFileSharingPolicy(b)
    expect(b.client.getFileSharingPolicy).toHaveBeenCalledTimes(1)
    stop()
    invalidateOrgFileSharingPolicy(target, 3)
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it("ignores the frame for this device's own save, which listeners already heard", async () => {
    const a = context()
    const heard = jest.fn()
    const stop = onOrgFileSharingPolicyChange(heard)
    const { revision: _revision, ...settings } = policy(0, false)
    await saveOrgFileSharingPolicy(a, settings, 1)
    expect(heard).toHaveBeenCalledTimes(1)
    invalidateOrgFileSharingPolicy(target, 2)
    expect(heard).toHaveBeenCalledTimes(1)
    await getOrgFileSharingPolicy(a)
    expect(a.client.getFileSharingPolicy).not.toHaveBeenCalled()
    stop()
  })

  it("does not let a read that began before the change restore the old policy", async () => {
    const a = context()
    let answer!: (value: CollabFileSharingPolicy) => void
    a.client.getFileSharingPolicy
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      .mockResolvedValueOnce(policy(2, false))
    const read = getOrgFileSharingPolicy(a)
    invalidateOrgFileSharingPolicy(target, 2)
    answer(policy(1))
    await expect(read).resolves.toEqual(policy(2, false))
  })
})
