import { createHash } from "node:crypto"
import {
  EMBEDDED_COGNIA_RELEASE_KEY_FINGERPRINT_SHA256,
  EMBEDDED_COGNIA_RELEASE_PUBKEY,
  getCliReleaseVerificationMode,
  isPlaceholderReleaseKey,
} from "./embedded-pubkey"

describe("embedded CLI release key metadata", () => {
  const bytes = Buffer.from(EMBEDDED_COGNIA_RELEASE_PUBKEY, "base64")

  it("exposes a generated SHA-256 fingerprint", () => {
    expect(bytes).toHaveLength(32)
    expect(EMBEDDED_COGNIA_RELEASE_KEY_FINGERPRINT_SHA256).toBe(
      createHash("sha256").update(bytes).digest("hex")
    )
  })

  it("reports checksum-only mode while the release key is a placeholder", () => {
    const placeholder = bytes.equals(Buffer.alloc(32))
    expect(isPlaceholderReleaseKey()).toBe(placeholder)
    expect(getCliReleaseVerificationMode()).toBe(
      placeholder ? "checksum-only" : "checksum-and-signature"
    )
  })
})
