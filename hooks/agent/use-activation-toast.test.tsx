/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

import { toast } from "@/components/ui/sonner"
import { useActivationToast } from "./use-activation-toast"

jest.mock("@/components/ui/sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock("next-intl", () => ({
  useTranslations: (scope: string) => {
    const t = (key: string) => `${scope}.${key}`
    return t
  },
}))

beforeEach(() => jest.clearAllMocks())

function report(...args: Parameters<ReturnType<typeof useActivationToast>>) {
  renderHook(() => useActivationToast()).result.current(...args)
}

it("announces a clean save in the caller's words, and stays quiet without any", () => {
  report({ state: "active" }, "Updated")
  report({ state: "active" })
  report({ state: "superseded" }, "Updated")
  expect(toast.success).toHaveBeenCalledTimes(2)
  expect(toast.success).toHaveBeenCalledWith("Updated")
  expect(toast.warning).not.toHaveBeenCalled()
})

it("says that an agent was switched off, with the localized reason", () => {
  report({ state: "blocked", code: "credential_missing", reason: "no keyring entry" }, "Updated")
  expect(toast.success).not.toHaveBeenCalled()
  expect(toast.warning).toHaveBeenCalledWith("externalAgent.activation.switchedOff", {
    description: "externalAgent.lifecycleErrors.credentialMissing",
  })
})

it("says that an agent could not connect, with what it answered", () => {
  report({ state: "connect-failed", reason: "spawn ENOENT" })
  expect(toast.warning).toHaveBeenCalledWith("externalAgent.activation.notConnected", {
    description: "spawn ENOENT",
  })
})
