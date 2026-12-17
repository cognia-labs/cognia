import { satisfiesMinVersion } from "./minimum-version"

describe("satisfiesMinVersion", () => {
  it("returns true when no constraint is given", () => {
    expect(satisfiesMinVersion("cognia 0.1.0")).toBe(true)
  })

  it("returns false when the binary is absent", () => {
    expect(satisfiesMinVersion(null, "0.1.0")).toBe(false)
  })

  it("accepts an equal version", () => {
    expect(satisfiesMinVersion("cognia 0.1.0", "0.1.0")).toBe(true)
  })

  it("accepts a higher version", () => {
    expect(satisfiesMinVersion("git version 2.43.0", "2.0.0")).toBe(true)
  })

  it("rejects a lower version", () => {
    expect(satisfiesMinVersion("cognia 0.1.0", "0.2.0")).toBe(false)
  })

  it("compares minor and patch correctly", () => {
    expect(satisfiesMinVersion("v1.2.3", "1.2.4")).toBe(false)
    expect(satisfiesMinVersion("v1.3.0", "1.2.9")).toBe(true)
  })

  it("is lenient (returns true) when the version string has no semver", () => {
    expect(satisfiesMinVersion("unknown build", "1.0.0")).toBe(true)
  })
})
