/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join("|")})` : key,
  useLocale: () => "en",
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), info: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock("@/lib/native/opener", () => ({ tryOpenUrl: jest.fn(async () => true) }))

import { toast } from "sonner"

import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"
import { tryOpenUrl } from "@/lib/native/opener"

import { useCloudSignOut } from "./use-cloud-sign-out"

function outcome(
  steps: CloudSignOutOutcome["steps"],
  overrides: Partial<CloudSignOutOutcome> = {}
): CloudSignOutOutcome {
  return {
    localAccountId: "acct_a",
    result: "completed",
    steps,
    state: "signed-out",
    endSessionUrl: null,
    ...overrides,
  }
}

const done: CloudSignOutOutcome["steps"] = {
  binding: "done",
  botLinks: "done",
  hostLink: "not-applicable",
  remoteRevocation: "done",
  browserSession: "not-applicable",
}

beforeEach(() => {
  jest.clearAllMocks()
})

async function run(
  options: Parameters<typeof useCloudSignOut>[0]
): Promise<CloudSignOutOutcome | null> {
  const { result } = renderHook(() => useCloudSignOut(options))
  let resolved: CloudSignOutOutcome | null = null
  await act(async () => {
    resolved = await result.current("acct_a")
  })
  return resolved
}

describe("useCloudSignOut", () => {
  it("announces a complete sign-out once", async () => {
    const signOut = jest.fn(async () => outcome(done))
    const resolved = await run({ signOut })
    expect(signOut).toHaveBeenCalledWith("acct_a")
    expect(resolved?.result).toBe("completed")
    expect(toast.success).toHaveBeenCalledWith("completed")
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("names the unfinished steps and says the local ones are retried", async () => {
    const signOut = jest.fn(async () =>
      outcome(
        { ...done, binding: "pending", botLinks: "pending", hostLink: "pending" },
        { result: "partial" }
      )
    )
    await run({ signOut })
    expect(toast.warning).toHaveBeenCalledWith(
      "partial(step.binding, step.botLinks, and step.hostLink)",
      { description: "retriedLater" }
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("does not promise a retry for a remote step", async () => {
    const signOut = jest.fn(async () =>
      outcome({ ...done, remoteRevocation: "failed" }, { result: "partial" })
    )
    await run({ signOut })
    expect(toast.warning).toHaveBeenCalledWith("partial(step.remoteRevocation)", {})
  })

  it("opens the issuer's logout page and reports a blocked one", async () => {
    const openUrl = jest.fn(async () => false)
    const signOut = jest.fn(async () =>
      outcome({ ...done, browserSession: "pending" }, { endSessionUrl: "https://id/logout" })
    )
    const resolved = await run({ signOut, openUrl })
    expect(openUrl).toHaveBeenCalledWith("https://id/logout")
    expect(resolved?.steps.browserSession).toBe("failed")
    expect(resolved?.result).toBe("partial")
    expect(toast.warning).toHaveBeenCalledWith("partial(step.browserSession)", {})
  })

  it("uses the native opener by default", async () => {
    const signOut = jest.fn(async () =>
      outcome({ ...done, browserSession: "pending" }, { endSessionUrl: "https://id/logout" })
    )
    const resolved = await run({ signOut })
    expect(tryOpenUrl).toHaveBeenCalledWith("https://id/logout")
    expect(resolved?.steps.browserSession).toBe("done")
    expect(toast.success).toHaveBeenCalledWith("completed")
  })

  it("adds that revocation is unsupported by the issuer", async () => {
    const signOut = jest.fn(async () => outcome({ ...done, remoteRevocation: "unsupported" }))
    await run({ signOut })
    expect(toast.success).toHaveBeenCalledWith("completed")
    expect(toast.info).toHaveBeenCalledWith("revocationUnsupported")
  })

  it("announces nothing for a superseded sign-out", async () => {
    const signOut = jest.fn(async () =>
      outcome({}, { result: "superseded", endSessionUrl: "https://id/logout" })
    )
    const resolved = await run({ signOut })
    expect(resolved?.result).toBe("superseded")
    expect(tryOpenUrl).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("reports a failed sign-out and resolves null", async () => {
    const signOut = jest.fn(async () => {
      throw new Error("keyring locked")
    })
    const resolved = await run({ signOut })
    expect(resolved).toBeNull()
    expect(toast.error).toHaveBeenCalledWith("failed(keyring locked)")
  })
})
