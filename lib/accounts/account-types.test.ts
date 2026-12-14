import { AccountRegistryError } from "@/lib/runtime/account-database-name"

import {
  ACCOUNT_REGISTRY_STATE_ID,
  clonePasswordVerifier,
  normalizeAccountDisplayName,
  type PasswordVerifierRecord,
} from "./account-types"

describe("account-types", () => {
  it("names the registry's singleton state row", () => {
    expect(ACCOUNT_REGISTRY_STATE_ID).toBe("singleton")
  })

  it("trims a display name", () => {
    expect(normalizeAccountDisplayName("  Ada Lovelace \n")).toBe("Ada Lovelace")
  })

  it("rejects a blank display name with an invalid-display-name registry error", () => {
    let thrown: unknown
    try {
      normalizeAccountDisplayName("   ")
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(AccountRegistryError)
    expect(thrown).toMatchObject({
      name: "AccountRegistryError",
      code: "invalid-display-name",
      message: "Account display name is required.",
    })
  })

  it("clones a password verifier without sharing its params", () => {
    const verifier: PasswordVerifierRecord = {
      algorithm: "pbkdf2-sha256",
      salt: "salt",
      hash: "hash",
      params: { iterations: 600_000 },
    }
    const copy = clonePasswordVerifier(verifier)
    expect(copy).toEqual(verifier)
    expect(copy).not.toBe(verifier)
    expect(copy.params).not.toBe(verifier.params)
    copy.params.iterations = 1
    expect(verifier.params.iterations).toBe(600_000)
  })
})
