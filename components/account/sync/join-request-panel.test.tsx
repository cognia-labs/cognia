/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => jest.requireActual("./test-intl").echoTranslations(),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/account-sync/enrollment/join", () => ({
  startJoin: jest.fn(),
  pollJoin: jest.fn(),
  completeJoin: jest.fn(),
  cancelJoin: jest.fn(),
}))
jest.mock("@/lib/account-sync/enrollment/platform", () => ({
  currentDevicePlatform: () => "web",
  suggestDeviceName: () => "Linux",
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { toast } from "sonner"

import type { AccountSyncContext } from "@/lib/account-sync/enrollment/context"
import { cancelJoin, completeJoin, pollJoin, startJoin } from "@/lib/account-sync/enrollment/join"

import { JOIN_POLL_MS, JoinRequestPanel } from "./join-request-panel"

const context = {} as AccountSyncContext
const join = { requestId: "req_1", expiresAt: Date.now() + 15 * 60_000 }

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.mocked(startJoin).mockResolvedValue(join as never)
})
afterEach(() => jest.useRealTimers())

async function start() {
  const onDone = jest.fn()
  render(<JoinRequestPanel context={context} onDone={onDone} />)
  await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-start")))
  await flush()
  return onDone
}

describe("JoinRequestPanel", () => {
  it("finishes an approved request on explicit retry without polling it again", async () => {
    jest.mocked(pollJoin).mockResolvedValue({ phase: "approved" })
    jest
      .mocked(completeJoin)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({} as never)
    const onDone = await start()
    await act(async () => {
      jest.advanceTimersByTime(4 * JOIN_POLL_MS)
    })
    expect(pollJoin).toHaveBeenCalledTimes(1)
    expect(onDone).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("offline")
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "section.retry" })))
    expect(completeJoin).toHaveBeenCalledTimes(2)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("keeps only one request in flight when polling is slow", async () => {
    let resolve!: (progress: { phase: "waiting" }) => void
    jest.mocked(pollJoin).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    await start()
    await act(async () => {
      jest.advanceTimersByTime(10 * JOIN_POLL_MS)
    })
    expect(pollJoin).toHaveBeenCalledTimes(1)
    await act(async () => resolve({ phase: "waiting" }))
    jest.mocked(pollJoin).mockResolvedValue({ phase: "waiting" })
    await act(async () => {
      jest.advanceTimersByTime(JOIN_POLL_MS)
    })
    expect(pollJoin).toHaveBeenCalledTimes(2)
  })

  it("serializes cancellation and the read that follows a failed cancellation", async () => {
    let resolve!: (state: { phase: "waiting" }) => void
    jest
      .mocked(pollJoin)
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
      .mockResolvedValue({ phase: "waiting" })
    jest.mocked(cancelJoin).mockRejectedValueOnce(new Error("offline"))
    await start()
    await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-cancel")))
    expect(pollJoin).toHaveBeenCalledTimes(1)
    expect(cancelJoin).not.toHaveBeenCalled()
    await act(async () => resolve({ phase: "waiting" }))
    expect(cancelJoin).toHaveBeenCalledTimes(1)
    expect(pollJoin).toHaveBeenCalledTimes(2)
  })

  it("finishes an approval already in flight when cancel was pressed", async () => {
    let release!: (result: { phase: "approved" }) => void
    jest.mocked(pollJoin).mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = done
        })
    )
    jest.mocked(completeJoin).mockResolvedValue({} as never)
    const done = await start()
    await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-cancel")))
    await act(async () => release({ phase: "approved" }))
    expect(cancelJoin).not.toHaveBeenCalled()
    expect(pollJoin).toHaveBeenCalledTimes(1)
    expect(completeJoin).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it("can return to the method chooser before applying or after cancellation", async () => {
    jest.mocked(pollJoin).mockResolvedValue({ phase: "waiting" })
    jest.mocked(cancelJoin).mockResolvedValue()
    const back = jest.fn()
    render(<JoinRequestPanel context={context} onDone={jest.fn()} onBack={back} />)
    expect(screen.getByRole("button", { name: "recover.back" })).toBeEnabled()
    await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-start")))
    expect(screen.queryByRole("button", { name: "recover.back" })).toBeNull()
    await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-cancel")))
    fireEvent.click(screen.getByRole("button", { name: "recover.back" }))
    expect(back).toHaveBeenCalledTimes(1)
  })

  it("asks, waits, shows the code, and completes on approval", async () => {
    jest
      .mocked(pollJoin)
      .mockResolvedValueOnce({ phase: "waiting" })
      .mockResolvedValueOnce({ phase: "code", code: "123 456", approverDeviceId: "dev_A" })
      .mockResolvedValue({ phase: "approved" })
    jest.mocked(completeJoin).mockResolvedValue({} as never)
    const onDone = await start()
    expect(startJoin).toHaveBeenCalledWith(context, { name: "Linux", platform: "web" })
    expect(screen.getByTestId("account-sync-join")).toHaveAttribute("data-phase", "waiting")
    await act(async () => {
      jest.advanceTimersByTime(JOIN_POLL_MS)
    })
    await flush()
    expect(screen.getByTestId("account-sync-join-code")).toHaveTextContent("123 456")
    expect(screen.getByText("join.expiresIn(15)")).toBeInTheDocument()
    await act(async () => {
      jest.advanceTimersByTime(JOIN_POLL_MS)
    })
    await flush()
    expect(completeJoin).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith("join.done")
  })

  it("shows how a request ended and lets the person ask again", async () => {
    jest.mocked(pollJoin).mockResolvedValue({ phase: "ended", reason: "denied" })
    await start()
    expect(screen.getByTestId("account-sync-join-ended")).toHaveTextContent("join.ended.denied")
    fireEvent.click(screen.getByTestId("account-sync-join-again"))
    expect(screen.getByTestId("account-sync-join-start")).toBeInTheDocument()
  })

  it("cancels", async () => {
    jest.mocked(pollJoin).mockResolvedValue({ phase: "waiting" })
    jest.mocked(cancelJoin).mockResolvedValue()
    await start()
    await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-cancel")))
    expect(cancelJoin).toHaveBeenCalledWith(context, join)
    expect(screen.getByTestId("account-sync-join-ended")).toHaveTextContent("join.ended.cancelled")
  })

  it("explains a failure to start", async () => {
    jest.mocked(startJoin).mockRejectedValue(new Error("boom"))
    render(<JoinRequestPanel context={context} onDone={jest.fn()} />)
    await act(async () => fireEvent.click(screen.getByTestId("account-sync-join-start")))
    expect(screen.getByRole("alert")).toHaveTextContent("errors.generic(boom)")
  })
})
