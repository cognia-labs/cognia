/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { OpencodeUnconfirmedList } from "./opencode-unconfirmed-list"
import type { OpencodeOutboxStatus, OpencodeUnconfirmedCommand } from "@/lib/tauri/fleet"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString() }),
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("@/components/ui/sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))

const resolveMock = jest.fn()
jest.mock("@/lib/tauri/fleet", () => ({
  fleetOpencodeOutboxResolve: (...args: unknown[]) => resolveMock(...args),
}))

function command(overrides: Partial<OpencodeUnconfirmedCommand> = {}): OpencodeUnconfirmedCommand {
  return {
    id: "c1",
    sessionId: "ses_1",
    createdAt: 0,
    excerpt: "please continue",
    reason: "unknown",
    lastError: "timeout",
    ...overrides,
  }
}

const RESOLVED: OpencodeOutboxStatus = {
  health: "healthy",
  path: "/tmp/outbox.json",
  error: null,
  unconfirmed: [],
}

beforeEach(() => {
  resolveMock.mockReset()
  toastSuccess.mockReset()
  toastError.mockReset()
})

describe("OpencodeUnconfirmedList", () => {
  it("renders nothing while every prompt is confirmed", () => {
    const { container } = render(
      <OpencodeUnconfirmedList unconfirmed={[]} onResolved={jest.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("lists each unconfirmed prompt with its session, time and reason", () => {
    render(
      <OpencodeUnconfirmedList
        unconfirmed={[
          command(),
          command({ id: "c2", sessionId: "ses_2", excerpt: "", reason: "conflict" }),
        ]}
        onResolved={jest.fn()}
      />
    )
    expect(screen.getByRole("region", { name: "title" })).toBeInTheDocument()
    expect(screen.getByText("please continue")).toBeInTheDocument()
    expect(screen.getByText("empty")).toBeInTheDocument()
    const meta = screen.getByTestId("fleet-opencode-unconfirmed-c2").textContent ?? ""
    expect(meta).toContain('"session":"ses_2"')
    expect(meta).toContain('"time":"1970-01-01T00:00:00.000Z"')
    expect(meta).toContain('"reason":"reason.conflict"')
    expect(
      screen.getByRole("button", { name: 'resendLabel:{"session":"ses_1"}' })
    ).toHaveTextContent("resend")
  })

  it("resends a prompt and hands back the resulting outbox", async () => {
    resolveMock.mockResolvedValue(RESOLVED)
    const onResolved = jest.fn()
    render(<OpencodeUnconfirmedList unconfirmed={[command()]} onResolved={onResolved} />)
    fireEvent.click(screen.getByTestId("fleet-opencode-unconfirmed-resend-c1"))
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith(RESOLVED))
    expect(resolveMock).toHaveBeenCalledWith("c1", "resend")
    expect(toastSuccess).toHaveBeenCalledWith("resent")
  })

  it("discards a prompt", async () => {
    resolveMock.mockResolvedValue(RESOLVED)
    const onResolved = jest.fn()
    render(<OpencodeUnconfirmedList unconfirmed={[command()]} onResolved={onResolved} />)
    fireEvent.click(screen.getByTestId("fleet-opencode-unconfirmed-discard-c1"))
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith(RESOLVED))
    expect(resolveMock).toHaveBeenCalledWith("c1", "discard")
    expect(toastSuccess).toHaveBeenCalledWith("discarded")
  })

  it("reports a failed resolution and keeps the list", async () => {
    resolveMock.mockRejectedValue(new Error("command c1 is not awaiting confirmation"))
    const onResolved = jest.fn()
    render(<OpencodeUnconfirmedList unconfirmed={[command()]} onResolved={onResolved} />)
    fireEvent.click(screen.getByTestId("fleet-opencode-unconfirmed-resend-c1"))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(toastError.mock.calls[0][0]).toContain("not awaiting confirmation")
    expect(onResolved).not.toHaveBeenCalled()
    expect(screen.getByTestId("fleet-opencode-unconfirmed-resend-c1")).not.toBeDisabled()
  })

  it("disables the actions while another Fleet action runs", () => {
    render(<OpencodeUnconfirmedList unconfirmed={[command()]} disabled onResolved={jest.fn()} />)
    expect(screen.getByTestId("fleet-opencode-unconfirmed-resend-c1")).toBeDisabled()
    expect(screen.getByTestId("fleet-opencode-unconfirmed-discard-c1")).toBeDisabled()
  })
})
