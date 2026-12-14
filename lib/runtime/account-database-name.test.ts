import {
  ACCOUNT_DB_PREFIX,
  ACCOUNT_ID_PATTERN,
  AccountRegistryError,
  ENCRYPTED_ACCOUNT_DB_SUFFIX,
  accountDatabaseName,
  assertAccountId,
  encryptedAccountDatabaseName,
} from "./account-database-name"

describe("account database names", () => {
  it("keeps the on-disk names of existing account databases", () => {
    // These strings name databases already on users' disks. Changing one
    // orphans every profile written by an earlier build.
    expect(ACCOUNT_DB_PREFIX).toBe("cognia-account-")
    expect(ENCRYPTED_ACCOUNT_DB_SUFFIX).toBe("-encrypted-v1")
    expect(accountDatabaseName("acct_legacy")).toBe("cognia-account-acct_legacy")
    expect(encryptedAccountDatabaseName("acct_legacy")).toBe(
      "cognia-account-acct_legacy-encrypted-v1"
    )
    expect(encryptedAccountDatabaseName("local_acct_a")).toBe(
      "cognia-account-local_acct_a-encrypted-v1"
    )
  })

  it("rejects unsafe account ids before deriving a database name", () => {
    expect(() => accountDatabaseName("acct ok")).toThrow(/account id/i)
    expect(() => accountDatabaseName("../acct")).toThrow(/account id/i)
    expect(() => encryptedAccountDatabaseName("bad/id")).toThrow(/account id/i)
    expect(() => accountDatabaseName("acct-ok_123")).not.toThrow()
  })
})

describe("assertAccountId", () => {
  it("returns a valid id unchanged", () => {
    expect(assertAccountId("acct_runtime")).toBe("acct_runtime")
    expect(assertAccountId("a".repeat(64))).toBe("a".repeat(64))
  })

  it("throws an invalid-account-id registry error for ids outside the pattern", () => {
    let thrown: unknown
    try {
      // The notification scope's fallback id is deliberately too short to be
      // an account, so it can never name an account database.
      assertAccountId("local")
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(AccountRegistryError)
    expect(thrown).toMatchObject({
      name: "AccountRegistryError",
      code: "invalid-account-id",
      message:
        "Account id must be 6-64 characters and contain only letters, numbers, underscores, or hyphens.",
    })
    for (const id of ["", "_leading", "a".repeat(65), "acct.dot"]) {
      expect(() => assertAccountId(id)).toThrow(AccountRegistryError)
    }
  })

  it("matches the pattern it enforces", () => {
    expect(ACCOUNT_ID_PATTERN.test("acct_a1")).toBe(true)
    expect(ACCOUNT_ID_PATTERN.test("acct")).toBe(false)
  })
})

describe("AccountRegistryError", () => {
  it("carries its code and name", () => {
    const error = new AccountRegistryError("account-exists", "Account acct_x already exists.")
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("AccountRegistryError")
    expect(error.code).toBe("account-exists")
    expect(error.message).toBe("Account acct_x already exists.")
  })
})
