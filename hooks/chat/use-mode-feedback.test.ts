/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import {
  awaitHostStateIntentSettlement,
  watchHostStateIntentSettlement,
} from "@/lib/db/mobile-outbound-queue"
import { useModeFeedback } from "./use-mode-feedback"

jest.mock("sonner", () => ({
  toast: { info: jest.fn(() => 42), warning: jest.fn(), success: jest.fn(), error: jest.fn() },
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  awaitHostStateIntentSettlement: jest.fn(),
  watchHostStateIntentSettlement: jest.fn(() => jest.fn()),
}))

beforeEach(() => {
  jest.clearAllMocks()
})
it.each(["applied", "pending", "rejected"] as const)(
  "distinguishes %s from local persistence",
  async (outcome) => {
    jest
      .mocked(awaitHostStateIntentSettlement)
      .mockResolvedValueOnce(
        outcome === "rejected" ? { outcome, code: "unsupported" } : { outcome }
      )
    const { result } = renderHook(useModeFeedback)
    await result.current.reportSync({ jobId: "a", sessionId: "s" })
    expect(toast.info).toHaveBeenCalledWith("syncQueued")
    await waitFor(() =>
      expect(awaitHostStateIntentSettlement).toHaveBeenCalledWith("a", expect.anything())
    )
    expect(toast.success).toHaveBeenCalledTimes(outcome === "applied" ? 1 : 0)
    expect(toast.warning).toHaveBeenCalledTimes(outcome === "rejected" ? 1 : 0)
  }
)
it("does not claim synchronization on unsupported or offline Hosts", async () => {
  const { result } = renderHook(useModeFeedback)
  await result.current.reportSync("local")
  await result.current.reportSync("unsupported")
  await result.current.reportSync("sync-failed")
  expect(toast.warning).toHaveBeenCalledTimes(2)
  expect(awaitHostStateIntentSettlement).not.toHaveBeenCalled()
})

it("updates pending feedback when the Host reconnects and supersedes earlier choices", async () => {
  const cancel = jest.fn()
  jest.mocked(awaitHostStateIntentSettlement).mockResolvedValue({ outcome: "pending" })
  jest.mocked(watchHostStateIntentSettlement).mockReturnValue(cancel)
  const { result } = renderHook(useModeFeedback)
  await result.current.reportSync({ sessionId: "chat", jobId: "old" })
  await result.current.reportSync({ sessionId: "chat", jobId: "new" })
  expect(cancel).toHaveBeenCalledTimes(1)
  const calls = jest.mocked(watchHostStateIntentSettlement).mock.calls
  expect(calls.map(([id]) => id)).toEqual(["old", "new"])
  calls[0]![1]({ outcome: "rejected", code: "gone" })
  calls[1]![1]({ outcome: "applied" })
  expect(toast.warning).not.toHaveBeenCalled()
  expect(toast.success).toHaveBeenCalledWith("syncApplied", { id: 42 })
})
