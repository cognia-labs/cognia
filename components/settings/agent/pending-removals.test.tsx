/** @jest-environment jsdom */

import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import EN from "@/i18n/messages/en/externalAgent.json"
import { toast } from "@/components/ui/sonner"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import type { ExternalAgentPendingRemoval } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"
import { PendingRemovals } from "./pending-removals"

const retryRemoval = jest.fn<Promise<ExternalAgentPendingRemoval | null>, [string]>()
jest.mock("@/lib/ai/agent/external/lifecycle/service", () => ({
  getExternalAgentLifecycleService: async () => ({ retryRemoval }),
}))
jest.mock("@/components/ui/sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

const stuck: ExternalAgentPendingRemoval = {
  configId: "gone",
  name: "Codex work",
  requestedAt: "2026-12-30T00:00:00.000Z",
  remaining: ["credentials", "state-root"],
  failures: { credentials: "keychain locked" },
}

function show(records: ExternalAgentPendingRemoval[]) {
  useExternalAgentStore.setState({
    pendingRemovals: Object.fromEntries(records.map((record) => [record.configId, record])),
  })
  return render(
    <NextIntlClientProvider locale="en" messages={{ externalAgent: EN }}>
      <PendingRemovals />
    </NextIntlClientProvider>
  )
}

beforeEach(() => jest.clearAllMocks())
afterEach(() => act(() => useExternalAgentStore.setState({ pendingRemovals: {} })))

it("shows nothing for a deletion that is still running", () => {
  const { failures: _failures, ...running } = stuck
  show([running])
  expect(screen.queryByTestId("pending-removals")).not.toBeInTheDocument()
})

it("names the agent, the step that failed and why", () => {
  show([stuck])
  const row = screen.getByTestId("pending-removal-gone")
  expect(row).toHaveTextContent("Codex work")
  expect(row).toHaveTextContent(/saved keys/i)
  expect(row).toHaveTextContent("keychain locked")
})

it("tries again and says how it went", async () => {
  const user = userEvent.setup()
  show([stuck])

  retryRemoval.mockResolvedValueOnce(stuck)
  await user.click(screen.getByRole("button", { name: "Try again" }))
  expect(retryRemoval).toHaveBeenCalledWith("gone")
  expect(toast.warning).toHaveBeenCalledTimes(1)

  retryRemoval.mockResolvedValueOnce(null)
  await user.click(screen.getByRole("button", { name: "Try again" }))
  expect(toast.success).toHaveBeenCalledTimes(1)

  retryRemoval.mockRejectedValueOnce(new Error("boom"))
  await user.click(screen.getByRole("button", { name: "Try again" }))
  expect(toast.error).toHaveBeenCalledTimes(1)
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled()
})
