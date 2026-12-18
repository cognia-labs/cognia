import {
  canonicalCredentialRef,
  canonicalDeploymentRef,
  decodeCredentialReference,
  encodeCredentialReference,
  sameCredentialRef,
  sameDeploymentRef,
} from "./profile-refs"

describe("profile refs", () => {
  it("names a deployment by its profile id, dropping the worker's old provider: prefix", () => {
    expect(canonicalDeploymentRef("openai")).toBe("openai")
    expect(canonicalDeploymentRef(" provider:openai ")).toBe("openai")
    expect(canonicalDeploymentRef("provider:plugin:kimi:subscription")).toBe(
      "plugin:kimi:subscription"
    )
    expect(sameDeploymentRef("provider:openai", "openai")).toBe(true)
    expect(sameDeploymentRef("openai", "anthropic")).toBe(false)
  })

  it("round-trips every credential kind through its wire string", () => {
    const refs = [
      { kind: "legacy-provider-settings", providerId: "openai" },
      { kind: "subscription-vault", providerId: "plugin:kimi:subscription" },
      { kind: "secret-store", secretId: "sec-1" },
      { kind: "env", var: "OPENAI_API_KEY" },
    ] as const
    expect(refs.map(encodeCredentialReference)).toEqual([
      "credential:openai",
      "vault:plugin:kimi:subscription",
      "secret:sec-1",
      "env:OPENAI_API_KEY",
    ])
    for (const ref of refs) {
      expect(decodeCredentialReference(encodeCredentialReference(ref))).toEqual(ref)
    }
  })

  it("rejects strings that name no slot", () => {
    for (const value of [
      "",
      "openai",
      ":openai",
      "credential:",
      "token:abc",
      "env:1BAD",
      "env:A-B",
    ]) {
      expect(decodeCredentialReference(value)).toBeUndefined()
      expect(canonicalCredentialRef(value)).toBeUndefined()
    }
    expect(canonicalCredentialRef(" credential:openai ")).toBe("credential:openai")
  })

  it("compares credential strings by the slot they name", () => {
    expect(sameCredentialRef(" credential:openai", "credential:openai ")).toBe(true)
    expect(sameCredentialRef("credential:openai", "vault:openai")).toBe(false)
    // An opaque ref matches only itself.
    expect(sameCredentialRef("cred-1", " cred-1")).toBe(true)
    expect(sameCredentialRef("openai", "credential:openai")).toBe(false)
    expect(sameCredentialRef("", "")).toBe(false)
  })
})
