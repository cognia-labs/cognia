import { subscriptionBlock } from "./subscription-state"

it("reads the person's switch, the installation and the repository without mixing them", () => {
  const on = { enabled: true }
  expect(subscriptionBlock(on, undefined)).toBeUndefined()
  expect(subscriptionBlock(on, {})).toBeUndefined()
  expect(subscriptionBlock(on, { installation: "suspended" })).toBe("installationSuspended")
  expect(subscriptionBlock(on, { installation: "revoked" })).toBe("installationRevoked")
  expect(subscriptionBlock({ enabled: true, resourceRemoved: true }, {})).toBe("repositoryRemoved")
  expect(
    subscriptionBlock({ enabled: false, resourceRemoved: true }, { installation: "suspended" })
  ).toBe("paused")
})
