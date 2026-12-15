import {
  buildSessionAssetUri,
  COGNIA_SESSION_ASSET_SCHEME,
  isFileHandoffItem,
  isSessionAssetUri,
  parseSessionAssetUri,
} from "./file-handoff"

const SAMPLE_SHA256 = "a".repeat(64)

describe("types/execution/file-handoff", () => {
  it("round-trips session asset URIs with special characters and optional sha256", () => {
    const uri = buildSessionAssetUri("session:tg/1", "asset:doc/v1", SAMPLE_SHA256.toUpperCase())
    expect(isSessionAssetUri(uri)).toBe(true)
    expect(uri.startsWith(COGNIA_SESSION_ASSET_SCHEME)).toBe(true)
    expect(parseSessionAssetUri(uri)).toEqual({
      sessionId: "session:tg/1",
      assetId: "asset:doc/v1",
      expectedSha256: SAMPLE_SHA256,
    })

    const bare = buildSessionAssetUri("s1", "a1")
    expect(parseSessionAssetUri(bare)).toEqual({ sessionId: "s1", assetId: "a1" })
  })

  it("rejects malformed URIs and invalid digests", () => {
    expect(parseSessionAssetUri("https://example.com/a.xlsx")).toBeNull()
    expect(parseSessionAssetUri("cognia-session-asset://only-session")).toBeNull()
    expect(parseSessionAssetUri("cognia-session-asset://s1/a1/extra")).toBeNull()
    expect(parseSessionAssetUri("cognia-session-asset://s1/a1?sha256=not-a-hash")).toBeNull()
    expect(parseSessionAssetUri("cognia-session-asset://%E0%A4%A/a1")).toBeNull()
    expect(() => buildSessionAssetUri("", "a1")).toThrow()
    expect(() => buildSessionAssetUri("s1", "a1", "short")).toThrow()
  })

  it("validates FileHandoffItem records strictly", () => {
    expect(
      isFileHandoffItem({
        assetId: "deliverable-1",
        sessionId: "session-1",
        filename: "report.xlsx",
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        byteSize: 4096,
        sha256: SAMPLE_SHA256,
        permission: "deliver",
      })
    ).toBe(true)
    expect(
      isFileHandoffItem({
        assetId: "deliverable-1",
        sessionId: "session-1",
        filename: "report.xlsx",
        mediaType: "application/octet-stream",
        byteSize: -1,
        sha256: SAMPLE_SHA256,
        permission: "read",
      })
    ).toBe(false)
    expect(
      isFileHandoffItem({
        assetId: "deliverable-1",
        sessionId: "session-1",
        filename: "report.xlsx",
        mediaType: "application/octet-stream",
        byteSize: 10,
        sha256: SAMPLE_SHA256,
        permission: "admin",
      })
    ).toBe(false)
  })
})
