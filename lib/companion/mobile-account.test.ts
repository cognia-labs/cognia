import { activeAccountNamespace } from "./credential-book"
import { mobileCompanionAccountId } from "./mobile-account"

jest.mock("@/lib/accounts/active-account-id", () => ({ DEFAULT_LOCAL_ACCOUNT_ID: "local_acct_a" }))
jest.mock("./credential-book", () => ({ activeAccountNamespace: jest.fn() }))

const legacy = { activeAccountId: null, unlockedAccountId: null, accounts: [] }

it("keeps the historical namespace on a phone without local profiles", () => {
  jest.mocked(activeAccountNamespace).mockReturnValueOnce(null).mockReturnValueOnce("adopted")
  expect(mobileCompanionAccountId(legacy)).toBe("local_acct_a")
  expect(mobileCompanionAccountId(legacy)).toBe("adopted")
})

it("follows the current unlocked profile and refuses a different or locked one", () => {
  const selected = { ...legacy, activeAccountId: "acct_two" }
  expect(mobileCompanionAccountId(selected)).toBeNull()
  expect(mobileCompanionAccountId({ ...selected, unlockedAccountId: "acct_one" })).toBeNull()
  expect(mobileCompanionAccountId({ ...selected, unlockedAccountId: "acct_two" })).toBe("acct_two")
})
