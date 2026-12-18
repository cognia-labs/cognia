/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join(",")})` : key
    t.has = () => true
    return t
  },
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"

import {
  AccountDeletionError,
  type OfficialDeletionState,
} from "@/lib/identity/official-account-deletion"
import { officialDeployment } from "@/lib/identity/official-deployment"
import type { LogtoSession } from "@/lib/logto/client"

import {
  OfficialAccountDeletion,
  type OfficialAccountDeletionDeps,
} from "./official-account-deletion"

const deployment = officialDeployment({})!
function token(sub: string): string {
  return `header.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.signature`
}
const session: LogtoSession = {
  issuer: deployment.issuer,
  clientId: "cognia-app",
  resource: deployment.audience,
  accessToken: token("usr_ada"),
  scopes: [],
  issuerKind: "oidc",
}
const drivers = jest.fn(() => ({
  drivers: { openUrl: jest.fn(), waitForCode: jest.fn() },
  redirectUri: "cn.cognia.app:/auth/callback",
  clientKind: "native" as const,
}))

const DAY_MS = 24 * 60 * 60 * 1000
/** A Worker that checks the confirmed window. */
function open(days = 7, status: "none" | "cancelled" = "none"): OfficialDeletionState {
  return { status, coolingOffDays: days, confirmsCoolingOffDays: true }
}
/** A pending request whose UTC timestamps are `days` apart. */
function pending(days: number, requestedAt = "2026-10-05T00:00:00.000Z"): OfficialDeletionState {
  return {
    status: "pending",
    requestedAt,
    purgeAfter: new Date(Date.parse(requestedAt) + days * DAY_MS).toISOString(),
    coolingOffDays: 7,
    confirmsCoolingOffDays: true,
  }
}

function renderWith(deps: OfficialAccountDeletionDeps) {
  return render(
    <OfficialAccountDeletion
      deployment={deployment}
      session={session}
      deps={{ drivers, readConfig: async () => ({ providers: [], coolingOffDays: 7 }), ...deps }}
    />
  )
}

async function startAndConfirm() {
  fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
  fireEvent.click(await screen.findByTestId("official-account-deletion-confirm-button"))
}

beforeEach(() => jest.clearAllMocks())

describe("OfficialAccountDeletion", () => {
  it("confirms, offers a backup first, signs in again, then re-reads before reporting", async () => {
    const confirm = jest.fn(async () => pending(7))
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(pending(7))
    renderWith({ read, confirm })

    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    expect(await screen.findByTestId("official-account-deletion-backup")).toHaveAttribute(
      "href",
      "/me/backup"
    )
    fireEvent.click(await screen.findByTestId("official-account-deletion-confirm-button"))

    expect(await screen.findByTestId("official-account-deletion-pending")).toBeInTheDocument()
    expect(drivers).toHaveBeenCalledWith(expect.objectContaining({ issuerKind: "oidc" }))
    expect(confirm).toHaveBeenCalledWith(
      deployment,
      expect.anything(),
      { redirectUri: "cn.cognia.app:/auth/callback", clientKind: "native" },
      session,
      expect.objectContaining({ signal: expect.any(AbortSignal), expectedCoolingOffDays: 7 })
    )
    // Mount, the start click, and the re-read after the request.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("requested"))
    expect(read).toHaveBeenCalledTimes(3)
    expect(screen.queryByTestId("official-account-deletion-window-differs")).toBeNull()
  })

  it("shows a scheduled window that differs from the confirmed one instead of claiming success", async () => {
    // The pinned Worker scheduled its own 7 days although 30 were confirmed.
    const confirm = jest.fn(async () => pending(7))
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(30))
      .mockResolvedValueOnce(open(30))
      .mockResolvedValueOnce(pending(7))
    renderWith({ read, confirm })
    await startAndConfirm()

    const alert = await screen.findByTestId("official-account-deletion-window-differs")
    expect(alert.textContent).toMatch(/^windowDiffers\(.+,7,30\)$/)
    expect(confirm).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expectedCoolingOffDays: 30 })
    )
    expect(toast.success).not.toHaveBeenCalled()
    // The request can still be withdrawn.
    expect(screen.getByTestId("official-account-deletion-cancel")).toBeEnabled()
  })

  it("does not claim success when the re-read carries no times to measure", async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce({ status: "pending", confirmsCoolingOffDays: true })
    renderWith({ read, confirm: jest.fn(async () => pending(7)) })
    await startAndConfirm()
    expect(
      await screen.findByTestId("official-account-deletion-window-unverified")
    ).toHaveTextContent("windowUnverified(7)")
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("asks for a new confirmation with the new window after 409 period_changed", async () => {
    const confirm = jest
      .fn()
      .mockRejectedValueOnce(new AccountDeletionError("period-changed", "changed"))
      .mockResolvedValueOnce(pending(10))
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(10))
      .mockResolvedValueOnce(pending(10))
    renderWith({ read, confirm })
    await startAndConfirm()

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("error.periodChanged"))
    expect(await screen.findByText("confirmBody(10)")).toBeInTheDocument()
    // Nothing is resent until the person confirms the new window.
    expect(confirm).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("official-account-deletion-confirm-button"))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("requested"))
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(confirm).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expectedCoolingOffDays: 10 })
    )
  })

  it("offers no request when the window is missing everywhere, and can read again", async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce({ status: "none", confirmsCoolingOffDays: true })
      .mockResolvedValueOnce(open(7))
    renderWith({ read, readConfig: async () => null })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.unknownPeriod")
    expect(screen.queryByTestId("official-account-deletion-start")).toBeNull()
    fireEvent.click(screen.getByTestId("official-account-deletion-retry"))
    expect(await screen.findByTestId("official-account-deletion-start")).toBeInTheDocument()
  })

  it("pauses new requests on a Worker that does not declare the check, but keeps status and cancel", async () => {
    const confirm = jest.fn()
    const readConfig = jest.fn(async () => ({ providers: [], coolingOffDays: 7 }))
    const first = renderWith({
      read: jest.fn(async () => ({ status: "none" as const, coolingOffDays: 7 })),
      confirm,
      readConfig,
    })
    expect(await screen.findByTestId("official-account-deletion-paused")).toHaveTextContent(
      "paused"
    )
    expect(screen.queryByTestId("official-account-deletion-start")).toBeNull()
    // The config's 200 never stands in for the declaration.
    expect(readConfig).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    first.unmount()

    const cancel = jest.fn(async () => ({ status: "cancelled" as const, coolingOffDays: 7 }))
    renderWith({
      read: jest.fn(async () => ({
        status: "pending" as const,
        requestedAt: "2026-10-05T00:00:00.000Z",
        purgeAfter: "2026-10-12T00:00:00.000Z",
      })),
      cancel,
    })
    expect(await screen.findByTestId("official-account-deletion-pending")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("official-account-deletion-cancel"))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("cancelled"))
    expect(await screen.findByTestId("official-account-deletion-paused")).toBeInTheDocument()
  })

  it("sends one request for a double confirmation click", async () => {
    let finish!: (state: OfficialDeletionState) => void
    const confirm = jest.fn(
      () =>
        new Promise<OfficialDeletionState>((resolve) => {
          finish = resolve
        })
    )
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(pending(7))
    renderWith({ read, confirm })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    const button = await screen.findByTestId("official-account-deletion-confirm-button")
    act(() => {
      button.click()
      button.click()
    })
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    await act(async () => finish(pending(7)))
    expect(await screen.findByTestId("official-account-deletion-pending")).toBeInTheDocument()
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it("reads before offering anything when the request's answer was lost, and never resends", async () => {
    const confirm = jest.fn(async () => {
      throw new AccountDeletionError("unknown-outcome", "timed out")
    })
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(pending(7))
    const first = renderWith({ read, confirm })
    await startAndConfirm()
    expect(await screen.findByTestId("official-account-deletion-pending")).toBeInTheDocument()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("requested"))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(3)
    first.unmount()

    // The lost request never arrived: say so, and only a new confirmation sends again.
    jest.clearAllMocks()
    const nothing = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
    renderWith({ read: nothing, confirm })
    await startAndConfirm()
    expect(await screen.findByTestId("official-account-deletion-not-scheduled")).toHaveTextContent(
      "error.notScheduledUnanswered"
    )
    expect(screen.getByTestId("official-account-deletion-start")).toBeInTheDocument()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("keeps checking a sent request by reading again when the re-read fails", async () => {
    const confirm = jest.fn(async () => pending(30))
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(30))
      .mockResolvedValueOnce(open(30))
      .mockRejectedValueOnce(new AccountDeletionError("offline", "offline"))
      .mockResolvedValueOnce(pending(7))
    renderWith({ read, confirm })
    await startAndConfirm()
    expect(await screen.findByRole("alert")).toHaveTextContent("error.offline")
    expect(screen.getByTestId("official-account-deletion-recheck")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("official-account-deletion-retry"))
    expect(
      await screen.findByTestId("official-account-deletion-window-differs")
    ).toBeInTheDocument()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("shows the purge in progress when the request meets an account already being purged", async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce({ status: "purging", confirmsCoolingOffDays: true })
    renderWith({
      read,
      confirm: jest.fn(async () => {
        throw new AccountDeletionError("in-progress", "already purging")
      }),
    })
    await startAndConfirm()
    expect(await screen.findByTestId("official-account-deletion-purging")).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith("error.inProgress")
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("goes back without asking anything", async () => {
    const confirm = jest.fn()
    renderWith({ read: jest.fn(async () => open(7, "cancelled")), confirm })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    fireEvent.click(await screen.findByTestId("official-account-deletion-back"))
    expect(screen.getByTestId("official-account-deletion-start")).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()
  })

  it("explains a confirmation by somebody else and stays on the confirmation", async () => {
    renderWith({
      read: jest.fn(async () => open(7)),
      confirm: jest.fn(async () => {
        throw new AccountDeletionError("different-person", "x")
      }),
    })
    await startAndConfirm()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("error.differentPerson"))
    expect(screen.getByTestId("official-account-deletion-confirm")).toBeInTheDocument()
  })

  it("lets the person stop waiting for the browser, without an error", async () => {
    let signal: AbortSignal | undefined
    const waitingDrivers = jest.fn((options: { signal?: AbortSignal }) => {
      signal = options.signal
      return drivers()
    })
    const confirm = jest.fn(
      () =>
        new Promise<never>((_, reject) => {
          signal!.addEventListener("abort", () => {
            const error = new Error("aborted")
            error.name = "AbortError"
            reject(error)
          })
        })
    )
    renderWith({
      read: jest.fn(async () => open(7)),
      confirm,
      drivers: waitingDrivers as never,
    })
    await startAndConfirm()
    fireEvent.click(await screen.findByTestId("official-account-deletion-stop"))
    expect(
      await screen.findByTestId("official-account-deletion-confirm-button")
    ).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("cancels a pending deletion and refuses to claim success when the server returns none", async () => {
    const cancel = jest
      .fn()
      .mockResolvedValueOnce(open(7, "cancelled"))
      .mockResolvedValueOnce(open(7))
    const read = jest.fn().mockResolvedValueOnce(pending(7)).mockResolvedValueOnce(pending(7))
    const first = renderWith({ read, cancel })
    fireEvent.click(await screen.findByTestId("official-account-deletion-cancel"))
    expect(await screen.findByTestId("official-account-deletion-start")).toBeInTheDocument()
    expect(cancel).toHaveBeenCalledWith(session)
    expect(toast.success).toHaveBeenCalledWith("cancelled")
    first.unmount()

    jest.clearAllMocks()
    renderWith({ read, cancel })
    fireEvent.click(await screen.findByTestId("official-account-deletion-cancel"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("error.nothingToCancel"))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("reads back a cancellation whose answer was lost instead of sending it again", async () => {
    const cancel = jest.fn(async () => {
      throw new AccountDeletionError("unknown-outcome", "timed out")
    })
    const read = jest
      .fn()
      .mockResolvedValueOnce(pending(7))
      .mockResolvedValueOnce(open(7, "cancelled"))
    const first = renderWith({ read, cancel })
    fireEvent.click(await screen.findByTestId("official-account-deletion-cancel"))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("cancelled"))
    expect(await screen.findByTestId("official-account-deletion-start")).toBeInTheDocument()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(2)
    first.unmount()

    jest.clearAllMocks()
    const stillPending = jest
      .fn()
      .mockResolvedValueOnce(pending(7))
      .mockResolvedValueOnce(pending(7))
    renderWith({ read: stillPending, cancel })
    fireEvent.click(await screen.findByTestId("official-account-deletion-cancel"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("error.cancelUnconfirmed"))
    expect(await screen.findByTestId("official-account-deletion-cancel")).toBeEnabled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("stops the real Web popup flow on Stop so a delayed callback never POSTs deletion", async () => {
    const popup = {
      closed: false,
      location: { replace: jest.fn() },
      close: jest.fn(function (this: { closed: boolean }) {
        this.closed = true
      }),
    }
    const openSpy = jest.spyOn(window, "open").mockReturnValue(popup as unknown as Window)
    let capturedState = ""
    popup.location.replace.mockImplementation((url: string) => {
      capturedState = new URL(url).searchParams.get("state") ?? ""
    })
    const postCalls: string[] = []
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            issuer: deployment.issuer,
            authorization_endpoint: `${deployment.issuer}/oauth2/authorize`,
            token_endpoint: `${deployment.issuer}/oauth2/token`,
          }),
          { status: 200 }
        )
      }
      if (url.endsWith("/oauth2/token")) {
        return new Response(
          JSON.stringify({
            access_token: token("usr_ada"),
            id_token: "fresh.id.token",
            expires_in: 900,
          }),
          { status: 200 }
        )
      }
      if (method === "POST") postCalls.push(url)
      return new Response(
        JSON.stringify({ status: "none", coolingOffDays: 10, confirmsCoolingOffDays: true }),
        { status: 200 }
      )
    })

    try {
      render(<OfficialAccountDeletion deployment={deployment} session={session} />)
      expect(await screen.findByText("description(10)")).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("official-account-deletion-start"))
      expect(await screen.findByText("confirmBody(10)")).toBeInTheDocument()
      fireEvent.click(await screen.findByTestId("official-account-deletion-confirm-button"))
      fireEvent.click(await screen.findByTestId("official-account-deletion-stop"))
      expect(
        await screen.findByTestId("official-account-deletion-confirm-button")
      ).toBeInTheDocument()

      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          source: window,
          data: {
            __cogniaLogto: true,
            code: "late-code",
            state: capturedState,
            error: null,
          },
        })
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(postCalls).toHaveLength(0)
      expect(toast.success).not.toHaveBeenCalled()
    } finally {
      openSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  it("resolves a refreshed session on retry, cancel, and window focus", async () => {
    const refreshed: LogtoSession = { ...session, accessToken: token("usr_ada") }
    let calls = 0
    const resolveSession = jest.fn(async () => {
      calls += 1
      return calls === 1 ? session : refreshed
    })
    const read = jest
      .fn()
      .mockRejectedValueOnce(new AccountDeletionError("unauthorized", "expired"))
      .mockResolvedValueOnce(open(7))
      .mockResolvedValueOnce(pending(7))
    render(
      <OfficialAccountDeletion
        deployment={deployment}
        session={session}
        deps={{
          drivers,
          read,
          resolveSession,
          readConfig: async () => ({ providers: [], coolingOffDays: 7 }),
        }}
      />
    )
    expect(await screen.findByRole("alert")).toHaveTextContent("error.unauthorized")
    fireEvent.click(screen.getByTestId("official-account-deletion-retry"))
    expect(await screen.findByTestId("official-account-deletion-start")).toBeInTheDocument()
    expect(read).toHaveBeenLastCalledWith(refreshed)

    fireEvent(window, new Event("focus"))
    expect(await screen.findByTestId("official-account-deletion-pending")).toBeInTheDocument()
  })

  it("names a failed read, including an offline one, and retries it", async () => {
    const read = jest
      .fn()
      .mockRejectedValueOnce(new AccountDeletionError("offline", "offline"))
      .mockResolvedValueOnce(open(7))
    renderWith({ read })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.offline")
    fireEvent.click(screen.getByTestId("official-account-deletion-retry"))
    expect(await screen.findByTestId("official-account-deletion-start")).toBeInTheDocument()
  })

  it("renders non-cancellable purging state and reloads when cancel gets 409 in-progress", async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce(pending(7))
      .mockResolvedValueOnce({ status: "purging" as const })
    const cancel = jest.fn(async () => {
      throw new AccountDeletionError("in-progress", "already purging")
    })
    renderWith({ read, cancel })

    fireEvent.click(await screen.findByTestId("official-account-deletion-cancel"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("error.inProgress"))
    expect(await screen.findByTestId("official-account-deletion-purging")).toHaveTextContent(
      "purging"
    )
    expect(screen.queryByTestId("official-account-deletion-cancel")).not.toBeInTheDocument()
  })

  it("reloads the policy before showing confirmation even without focus changes", async () => {
    const read = jest.fn().mockResolvedValueOnce(open(10)).mockResolvedValueOnce(open(19))
    renderWith({ read })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    expect(await screen.findByText("confirmBody(19)")).toBeInTheDocument()
  })

  it("uses coolingOffDays from runtime config when a declaring GET omits it", async () => {
    const readConfig = jest.fn(async () => ({ providers: ["feishu" as const], coolingOffDays: 14 }))
    const confirm = jest.fn(async () => pending(14))
    renderWith({
      read: jest.fn(async () => ({
        status: "none" as const,
        confirmsCoolingOffDays: true as const,
      })),
      readConfig,
      confirm,
    })
    expect(await screen.findByText("description(14)")).toBeInTheDocument()
    expect(readConfig).toHaveBeenCalledWith(deployment, { forceRefresh: true })
    fireEvent.click(screen.getByTestId("official-account-deletion-start"))
    expect(await screen.findByText("confirmBody(14)")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("official-account-deletion-confirm-button"))
    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ expectedCoolingOffDays: 14 })
      )
    )
  })
})
