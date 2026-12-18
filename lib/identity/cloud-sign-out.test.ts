import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import type { LogtoSignOutReport } from "@/lib/logto/app-session"
import { LogtoSessionLockError } from "@/lib/logto/session-lock"

import { signOutOfCloud, withBrowserSessionResult } from "./cloud-sign-out"
import type { CloudSessionState } from "./cloud-session"
import type { SignOutCleanup } from "./complete-sign-in"

function report(over: Partial<LogtoSignOutReport> = {}): LogtoSignOutReport {
  return {
    hadSession: true,
    cleared: true,
    cleanup: { status: "done", detail: { botLinks: "done", hostLink: "not-applicable" } },
    refreshTokenRevocation: { status: "revoked" },
    accessTokenRevocation: { status: "self-expiring" },
    endSessionUrl: null,
    ...over,
  }
}

const signedOut = async (): Promise<CloudSessionState> => ({ status: "signed-out" })

describe("signOutOfCloud", () => {
  it("reports a complete sign-out and reads the state back", async () => {
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () => report(),
      readState: signedOut,
    })
    expect(outcome).toEqual({
      localAccountId: "acct_a",
      result: "completed",
      steps: {
        binding: "done",
        botLinks: "done",
        hostLink: "not-applicable",
        remoteRevocation: "done",
        browserSession: "not-applicable",
      },
      state: "signed-out",
      endSessionUrl: null,
    })
  })

  it("passes the cleanup the binding deactivation for the same profile", async () => {
    const complete = jest.fn(async (): Promise<SignOutCleanup> => ({
      botLinks: "done",
      hostLink: "done",
    }))
    await signOutOfCloud("acct_a", {
      complete,
      readState: signedOut,
      signOut: async (deps) => {
        const detail = await deps.afterClear!({ assertCurrent: () => {} })
        return report({ cleanup: { status: "done", detail } })
      },
    })
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ localAccountId: "acct_a" }))
  })

  it("is partial when the binding could not be deactivated, without failing the sign-out", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () => report({ cleanup: { status: "failed", error: new Error("db") } }),
      readState: signedOut,
    })
    expect(outcome.result).toBe("partial")
    expect(outcome.steps).toMatchObject({
      binding: "pending",
      hostLink: "pending",
      botLinks: "pending",
      remoteRevocation: "done",
    })
    warn.mockRestore()
  })

  it("is partial when the issuer did not confirm the revocation", async () => {
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () =>
        report({ refreshTokenRevocation: { status: "failed", reason: "timeout" } }),
      readState: signedOut,
    })
    expect(outcome.result).toBe("partial")
    expect(outcome.steps.remoteRevocation).toBe("failed")
  })

  it("names an issuer without revocation as unsupported, not as a failure", async () => {
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () =>
        report({
          refreshTokenRevocation: { status: "unsupported" },
          accessTokenRevocation: { status: "unsupported" },
        }),
      readState: signedOut,
    })
    expect(outcome.result).toBe("completed")
    expect(outcome.steps.remoteRevocation).toBe("unsupported")
  })

  it("does not claim a revocation when there was no session or it was skipped", async () => {
    const none = await signOutOfCloud("acct_a", {
      signOut: async () =>
        report({ hadSession: false, refreshTokenRevocation: null, accessTokenRevocation: null }),
      readState: signedOut,
    })
    expect(none.steps.remoteRevocation).toBe("not-applicable")
    const skipped = await signOutOfCloud("acct_a", {
      options: { revoke: false },
      signOut: async () => report({ refreshTokenRevocation: null, accessTokenRevocation: null }),
      readState: signedOut,
    })
    expect(skipped.steps.remoteRevocation).toBe("not-applicable")
  })

  it("propagates a failed credential clear: nothing changed", async () => {
    await expect(
      signOutOfCloud("acct_a", {
        signOut: async () => {
          throw new Error("native deletion denied")
        },
        readState: signedOut,
      })
    ).rejects.toThrow("native deletion denied")
  })

  it.each([
    new LogtoSessionLockError("The authentication lock is no longer held."),
    new AccountScopeChangedError(),
  ])("reports a superseded sign-out instead of an error (%s)", async (error) => {
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () => {
        throw error
      },
      readState: async () => ({ status: "signed-out" }),
    })
    expect(outcome).toMatchObject({ result: "superseded", steps: {}, endSessionUrl: null })
  })

  it("says the state is unreadable rather than guessing it", async () => {
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () => report(),
      readState: async () => {
        throw new Error("registry closed")
      },
    })
    expect(outcome.state).toBe("unreadable")
  })
})

describe("withBrowserSessionResult", () => {
  it("leaves the browser step to the caller and records whether it opened", async () => {
    const outcome = await signOutOfCloud("acct_a", {
      signOut: async () => report({ endSessionUrl: "https://id.test/end" }),
      readState: signedOut,
    })
    expect(outcome.result).toBe("completed")
    expect(outcome.steps.browserSession).toBe("pending")
    expect(withBrowserSessionResult(outcome, true)).toMatchObject({
      result: "completed",
      steps: { browserSession: "done" },
    })
    expect(withBrowserSessionResult(outcome, false)).toMatchObject({
      result: "partial",
      steps: { browserSession: "failed" },
    })
  })
})
