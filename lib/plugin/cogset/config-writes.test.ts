import { isUnrecordedConfigWrite, writeConfigUnrecorded } from "./config-writes"

const manifest = {
  configSchema: { properties: { token: { type: "string", secret: true } } },
}

describe("config writes that are not the user's", () => {
  it("are known by plugin and non-secret values, only while they run", async () => {
    const seen: boolean[] = []
    await writeConfigUnrecorded(
      "gh",
      { org: "acme", repo: "x", token: "t" },
      manifest,
      async () => {
        seen.push(
          isUnrecordedConfigWrite("gh", { repo: "x", org: "acme", token: "$KEYCHAIN" }),
          isUnrecordedConfigWrite("gh", { org: "other", repo: "x" }),
          isUnrecordedConfigWrite("pdf", { org: "acme", repo: "x" })
        )
      }
    )
    expect(seen).toEqual([true, false, false])
    expect(isUnrecordedConfigWrite("gh", { org: "acme", repo: "x" })).toBe(false)
  })

  it("stop counting when the write fails, and the failure reaches the caller", async () => {
    await expect(
      writeConfigUnrecorded("gh", { a: 1 }, {}, async () => {
        throw new Error("disk full")
      })
    ).rejects.toThrow("disk full")
    expect(isUnrecordedConfigWrite("gh", { a: 1 })).toBe(false)
  })

  it("keep two writes of one plugin apart", async () => {
    const gate = Promise.withResolvers<void>()
    const first = writeConfigUnrecorded("gh", { a: 1 }, {}, () => gate.promise)
    await writeConfigUnrecorded("gh", { a: 2 }, {}, async () => {
      expect(isUnrecordedConfigWrite("gh", { a: 1 })).toBe(true)
      expect(isUnrecordedConfigWrite("gh", { a: 2 })).toBe(true)
    })
    expect(isUnrecordedConfigWrite("gh", { a: 1 })).toBe(true)
    expect(isUnrecordedConfigWrite("gh", { a: 2 })).toBe(false)
    gate.resolve()
    await first
  })
})
