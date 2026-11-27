import { isLocalOnlySpan, LOCAL_ONLY_METADATA_KEY } from "./span-locality"

describe("isLocalOnlySpan", () => {
  it("is true only for an explicit localOnly marker", () => {
    expect(isLocalOnlySpan({ metadata: { [LOCAL_ONLY_METADATA_KEY]: true } })).toBe(true)
    expect(isLocalOnlySpan({ metadata: { localOnly: "true" } })).toBe(false)
    expect(isLocalOnlySpan({ metadata: { origin: "sidecar" } })).toBe(false)
    expect(isLocalOnlySpan({})).toBe(false)
  })
})
