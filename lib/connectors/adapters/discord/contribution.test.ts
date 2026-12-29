/** @jest-environment node */
import { discordContribution } from "./contribution"

describe("discordContribution", () => {
  it("re-reads rosters from before revision 1 and drops their guild-wide count", () => {
    expect(discordContribution.platform).toBe("discord")
    expect(discordContribution.roomRoster?.staleBefore).toBe(1)
    expect(
      discordContribution.roomRoster?.legacyDisplay?.({
        tier: "partial",
        members: [{ remoteUserId: "owner", role: "owner" }],
        memberCount: 10_000,
        readAt: 5,
      })
    ).toEqual({ tier: "partial", members: [{ remoteUserId: "owner", role: "owner" }], readAt: 5 })
  })

  it("skips the parts a job recorded as delivered", () => {
    expect(discordContribution.resumesMultipart).toBe(true)
  })

  it("counts on a repeated nonce for the past few minutes only", () => {
    expect(discordContribution.dedupeWindowMs).toBeLessThanOrEqual(3 * 60_000)
  })
})
