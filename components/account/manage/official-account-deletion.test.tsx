/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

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

import { AccountDeletionError } from "@/lib/identity/official-account-deletion"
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

function renderWith(deps: OfficialAccountDeletionDeps) {
  return render(
    <OfficialAccountDeletion
      deployment={deployment}
      session={session}
      deps={{ drivers, readConfig: async () => ({ providers: [], coolingOffDays: 7 }), ...deps }}
    />
  )
}

beforeEach(() => jest.clearAllMocks())

describe("OfficialAccountDeletion", () => {
  it("confirms, offers a backup first, signs in again, then shows the purge date", async () => {
    const confirm = jest.fn(async () => ({
      status: "pending" as const,
      purgeAfter: "2026-10-12T00:00:00.000Z",
    }))
    renderWith({ read: jest.fn(async () => ({ status: "none" as const })), confirm })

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
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(toast.success).toHaveBeenCalledWith("requested")
  })

  it("goes back without asking anything", async () => {
    const confirm = jest.fn()
    renderWith({ read: jest.fn(async () => ({ status: "cancelled" as const })), confirm })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    fireEvent.click(await screen.findByTestId("official-account-deletion-back"))
    expect(screen.getByTestId("official-account-deletion-start")).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()
  })

  it("explains a confirmation by somebody else and stays on the confirmation", async () => {
    renderWith({
      read: jest.fn(async () => ({ status: "none" as const })),
      confirm: jest.fn(async () => {
        throw new AccountDeletionError("different-person", "x")
      }),
    })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    fireEvent.click(await screen.findByTestId("official-account-deletion-confirm-button"))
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
      read: jest.fn(async () => ({ status: "none" as const })),
      confirm,
      drivers: waitingDrivers as never,
    })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    fireEvent.click(await screen.findByTestId("official-account-deletion-confirm-button"))
    fireEvent.click(await screen.findByTestId("official-account-deletion-stop"))
    expect(
      await screen.findByTestId("official-account-deletion-confirm-button")
    ).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("cancels a pending deletion and refuses to claim success when the server returns none", async () => {
    const cancel = jest
      .fn()
      .mockResolvedValueOnce({ status: "cancelled" as const })
      .mockResolvedValueOnce({ status: "none" as const })
    const read = jest
      .fn()
      .mockResolvedValueOnce({ status: "pending" as const, purgeAfter: "2026-10-12" })
      .mockResolvedValueOnce({ status: "pending" as const, purgeAfter: "2026-10-12" })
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
      return new Response(JSON.stringify({ status: "none", coolingOffDays: 10 }), { status: 200 })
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
      .mockResolvedValueOnce({ status: "none" as const })
      .mockResolvedValueOnce({ status: "pending" as const, purgeAfter: "2026-10-12" })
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

  it("names a failed read and retries it", async () => {
    const read = jest
      .fn()
      .mockRejectedValueOnce(new AccountDeletionError("unauthorized", "expired"))
      .mockResolvedValueOnce({ status: "none" })
    renderWith({ read })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.unauthorized")
    fireEvent.click(screen.getByTestId("official-account-deletion-retry"))
    expect(await screen.findByTestId("official-account-deletion-start")).toBeInTheDocument()
  })

  it("renders non-cancellable purging state and reloads when cancel gets 409 in-progress", async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce({ status: "pending" as const, purgeAfter: "2026-10-12" })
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
    const read = jest
      .fn()
      .mockResolvedValueOnce({ status: "none", coolingOffDays: 10 })
      .mockResolvedValueOnce({ status: "none", coolingOffDays: 19 })
    renderWith({ read })
    fireEvent.click(await screen.findByTestId("official-account-deletion-start"))
    expect(await screen.findByText("confirmBody(19)")).toBeInTheDocument()
  })

  it("never promises seven days when neither response carries the policy", async () => {
    renderWith({ read: async () => ({ status: "none" }), readConfig: async () => null })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.unknownPeriod")
    expect(screen.queryByTestId("official-account-deletion-start")).toBeNull()
  })

  it("uses coolingOffDays from runtime config when GET /api/account/deletion omits it", async () => {
    const readConfig = jest.fn(async () => ({ providers: ["feishu" as const], coolingOffDays: 14 }))
    renderWith({
      read: jest.fn(async () => ({ status: "none" as const })),
      readConfig,
    })
    expect(await screen.findByText("description(14)")).toBeInTheDocument()
    expect(readConfig).toHaveBeenCalledWith(deployment, { forceRefresh: true })
    fireEvent.click(screen.getByTestId("official-account-deletion-start"))
    expect(await screen.findByText("confirmBody(14)")).toBeInTheDocument()
  })
})
