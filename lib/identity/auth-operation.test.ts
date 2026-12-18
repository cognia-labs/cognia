import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import { LogtoAuthOperationSupersededError } from "@/lib/logto/app-session"
import { LogtoSessionLockError } from "@/lib/logto/session-lock"

import {
  SignInIncompleteError,
  isSupersededAuthError,
  resultOfSteps,
  unfinishedSteps,
  withSignInRecheck,
} from "./auth-operation"

describe("isSupersededAuthError", () => {
  it("recognises every way an operation's scope can go away", () => {
    expect(isSupersededAuthError(new AccountScopeChangedError())).toBe(true)
    expect(isSupersededAuthError(new LogtoSessionLockError("lost"))).toBe(true)
    expect(isSupersededAuthError(new LogtoAuthOperationSupersededError())).toBe(true)
    const databaseScope = Object.assign(new Error("database scope changed"), {
      code: "database_scope_changed",
    })
    expect(isSupersededAuthError(databaseScope)).toBe(true)
  })

  it("does not mistake a storage or network failure for a superseded operation", () => {
    expect(isSupersededAuthError(new Error("QuotaExceededError"))).toBe(false)
    expect(isSupersededAuthError(new TypeError("Failed to fetch"))).toBe(false)
    expect(isSupersededAuthError("database_scope_changed")).toBe(false)
  })
})

describe("resultOfSteps", () => {
  it("is completed when every step finished, is unsupported or does not apply", () => {
    expect(
      resultOfSteps({
        binding: "done",
        remoteRevocation: "unsupported",
        hostLink: "not-applicable",
      })
    ).toBe("completed")
  })

  it("is partial while a step is pending or failed, and names those steps", () => {
    const steps = { binding: "done", remoteRevocation: "failed", hostLink: "pending" } as const
    expect(resultOfSteps(steps)).toBe("partial")
    expect(unfinishedSteps(steps)).toEqual(["remoteRevocation", "hostLink"])
  })
})

describe("withSignInRecheck", () => {
  const active = async () =>
    ({
      status: "active",
      session: {} as never,
      identity: { userId: "usr_a", logtoSubject: "a" },
    }) as const

  it("passes a failure before the commit through unchanged", async () => {
    const readBack = jest.fn(active)
    await expect(
      withSignInRecheck(async () => {
        throw new Error("popup blocked")
      }, readBack)
    ).rejects.toThrow("popup blocked")
    expect(readBack).not.toHaveBeenCalled()
  })

  it("reports the read-back state when a step after the commit fails", async () => {
    const cause = new Error("binding write failed")
    const failure = withSignInRecheck(
      async (committed) => {
        committed()
        throw cause
      },
      async () => ({ status: "reauth-required", reason: "binding-missing", sessionMetadata: null })
    )
    await expect(failure).rejects.toBeInstanceOf(SignInIncompleteError)
    await expect(failure).rejects.toMatchObject({ state: "reauth-required", cause })
  })

  it("keeps a superseded sign-in superseded", async () => {
    await expect(
      withSignInRecheck(async (committed) => {
        committed()
        throw new AccountScopeChangedError()
      }, active)
    ).rejects.toBeInstanceOf(AccountScopeChangedError)
  })

  it("says unreadable when the read-back fails", async () => {
    await expect(
      withSignInRecheck(
        async (committed) => {
          committed()
          throw new Error("late failure")
        },
        async () => {
          throw new Error("registry closed")
        }
      )
    ).rejects.toMatchObject({ state: "unreadable" })
  })

  it("returns the result when nothing failed", async () => {
    expect(await withSignInRecheck(async (committed) => (committed(), "ok"), active)).toBe("ok")
  })
})
