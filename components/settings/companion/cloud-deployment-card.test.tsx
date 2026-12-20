/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

import en from "@/i18n/messages/en/account.json"
import { CLOUD_OFFLINE_KEY_PREFIX } from "@/components/account/cloud-sign-in-gate"
import type { DeploymentDiscovery, ReadyDeployment } from "@/lib/identity/deployment-discovery"
import type { CloudSessionState } from "@/lib/identity/cloud-session"
import { officialDeployment } from "@/lib/identity/official-deployment"
import { completeSignOut } from "@/lib/identity/complete-sign-in"
import { signOutFromLogto } from "@/lib/logto/app-session"
import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"

import { CloudDeploymentCard, type CloudDeploymentCardDeps } from "./cloud-deployment-card"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => {
    const t = (key: string, values?: Record<string, unknown>) =>
      `${ns}.${key}${values ? `(${Object.values(values).join(",")})` : ""}`
    t.has = () => true
    return t
  },
  useLocale: () => "en",
}))
jest.mock("next/navigation", () => ({ usePathname: () => "/" }))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn(), info: jest.fn() },
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct_active" }))
jest.mock("@/lib/native/opener", () => ({
  openUrl: jest.fn(),
  tryOpenUrl: jest.fn(async () => true),
}))
// The default check path; tests that inject `discover` never reach it.
const mockDiscoverDeployment = jest.fn()
jest.mock("@/lib/identity/deployment-discovery", () => ({
  ...jest.requireActual("@/lib/identity/deployment-discovery"),
  discoverDeployment: (...args: unknown[]) => mockDiscoverDeployment(...args),
}))
jest.mock("@/lib/logto/app-session", () => ({
  ...jest.requireActual("@/lib/logto/app-session"),
  signOutFromLogto: jest.fn(),
  signOutLeftTokensLive: () => false,
}))
jest.mock("@/lib/identity/complete-sign-in", () => ({ completeSignOut: jest.fn() }))
jest.mock("@/lib/identity/cloud-session", () => ({
  ...jest.requireActual("@/lib/identity/cloud-session"),
  readCloudSessionState: jest.fn(),
}))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (state: unknown) => unknown) =>
    selector({ loaded: true, locked: false, unlockedAccountId: null, activeAccountId: null }),
}))

const FP = "ab".repeat(32)

const ready: ReadyDeployment = {
  status: "ready",
  baseUrl: "https://cloud.example",
  config: {} as ReadyDeployment["config"],
  social: [
    { provider: "github", directSignIn: "social:github" },
    { provider: "feishu-web", directSignIn: "social:feishu-web" },
    { provider: "okta-custom", directSignIn: "social:okta-custom" },
  ],
  collaborationServiceUrl: "https://cloud.example/collab",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: "https://cloud.example",
}

function memory() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  }
}

function outcome(
  steps: CloudSignOutOutcome["steps"],
  endSessionUrl: string | null = null
): CloudSignOutOutcome {
  return {
    localAccountId: "acct_a",
    result: Object.values(steps).some((step) => step === "failed" || step === "pending")
      ? "partial"
      : "completed",
    steps: {
      binding: "done",
      ...steps,
      ...(endSessionUrl ? { browserSession: "pending" as const } : {}),
    },
    state: "signed-out",
    endSessionUrl,
  }
}

function deps(overrides: Partial<CloudDeploymentCardDeps> = {}): CloudDeploymentCardDeps {
  return {
    localAccountId: "acct_a",
    discover: jest.fn(async () => ready as DeploymentDiscovery),
    readState: jest.fn(async () => ({ status: "signed-out" }) as CloudSessionState),
    signOut: jest.fn(async () => outcome({})),
    requestSignIn: jest.fn(),
    reload: jest.fn(),
    storage: { local: memory() },
    ...overrides,
  }
}

async function confirmSignOut() {
  fireEvent.click(await screen.findByTestId("cloud-deployment-sign-out-dialog-confirm"))
}

beforeEach(() => {
  sessionStorage.clear()
  jest.clearAllMocks()
})

describe("CloudDeploymentCard", () => {
  it("starts on the form when the profile has no deployment, and refuses a bad address", () => {
    const d = deps()
    render(<CloudDeploymentCard deps={d} />)
    expect(screen.getByTestId("cloud-deployment-form")).toBeInTheDocument()
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: "not a url" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    expect(screen.getByTestId("cloud-deployment-error")).toHaveTextContent(
      "account.cloud.deployment.error.invalid"
    )
    expect(d.discover).not.toHaveBeenCalled()
  })

  it("says what is missing when Check is tapped with an empty address", () => {
    const d = deps()
    render(<CloudDeploymentCard deps={d} />)
    const check = screen.getByTestId("cloud-deployment-check")
    expect(check).toBeEnabled()
    fireEvent.click(check)
    expect(screen.getByTestId("cloud-deployment-error")).toHaveTextContent(
      "account.cloud.deployment.error.invalid"
    )
    expect(d.discover).not.toHaveBeenCalled()
  })

  it.each(["url", "fingerprint"])(
    "requires a fresh check after editing the %s during or after discovery",
    async (field) => {
      let complete!: (ready: ReadyDeployment) => void
      const discover = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<ReadyDeployment>((resolve) => {
              complete = resolve
            })
        )
        .mockResolvedValue(ready)
      const d = deps({ discover })
      render(<CloudDeploymentCard deps={d} />)
      const check = screen.getByTestId("cloud-deployment-check")
      const input = screen.getByTestId(`cloud-deployment-${field}`)
      fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
        target: { value: "https://first.example" },
      })
      fireEvent.click(check)
      fireEvent.change(input, {
        target: { value: field === "url" ? "https://second.example" : FP },
      })
      await act(async () => complete(ready))
      expect(screen.queryByTestId("cloud-deployment-use")).not.toBeInTheDocument()
      expect(screen.queryByTestId("cloud-deployment-result")).not.toBeInTheDocument()
      fireEvent.click(check)
      await screen.findByTestId("cloud-deployment-use")
      fireEvent.change(input, { target: { value: field === "url" ? "https://third.example" : "" } })
      expect(screen.queryByTestId("cloud-deployment-use")).not.toBeInTheDocument()
      expect(screen.queryByTestId("cloud-deployment-result")).not.toBeInTheDocument()
      fireEvent.click(check)
      fireEvent.click(await screen.findByTestId("cloud-deployment-use"))
      expect(screen.getByTestId("cloud-deployment-current-url")).toHaveTextContent(
        field === "url" ? "https://third.example" : "https://first.example"
      )
      expect(screen.queryByText(FP)).not.toBeInTheDocument()
    }
  )

  it("lets the embedding account page own the only session and sign-in actions", async () => {
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.default",
      JSON.stringify({ baseUrl: "https://cloud.example" })
    )
    const d = deps({ storage: { local } })
    render(<CloudDeploymentCard frame="plain" manageConnectionOnly deps={d} />)
    expect(await screen.findByTestId("cloud-deployment-change")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-deployment-forget")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-deployment-session")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-deployment-sign-out")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-deployment-sign-in")).not.toBeInTheDocument()
    expect(d.readState).not.toHaveBeenCalled()
    expect(d.discover).not.toHaveBeenCalled()
  })

  it("checks the normalized address, shows what it offers, and only then stores it", async () => {
    const d = deps()
    sessionStorage.setItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`, "1")
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: " cloud.example:27890/ " },
    })
    fireEvent.change(screen.getByTestId("cloud-deployment-fingerprint"), {
      target: { value: "AB:" + "ab:".repeat(30) + "AB" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    const result = await screen.findByTestId("cloud-deployment-result")
    expect(d.discover).toHaveBeenCalledWith({
      baseUrl: "https://cloud.example:27890",
      fingerprint: FP,
    })
    expect(result).toHaveAttribute("data-status", "ready")
    // Known targets get their label, the Feishu connector's real target
    // included. An unknown target stays visible under its own name.
    expect(screen.getByTestId("cloud-deployment-result-providers")).toHaveTextContent(
      "account.cloud.provider.github, account.cloud.provider.feishu-web, okta-custom"
    )
    expect(screen.getByText("https://cloud.example/collab")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("cloud-deployment-use"))
    expect(await screen.findByTestId("cloud-deployment-current")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-deployment-current-url")).toHaveTextContent(
      "https://cloud.example:27890"
    )
    const stored = (d.storage!.local as ReturnType<typeof memory>).map.get(
      "cognia.cloud.deployment.acct_a"
    )
    expect(JSON.parse(stored!)).toEqual({ baseUrl: "https://cloud.example:27890", fingerprint: FP })
    // The tab's "continue offline" no longer stands: the gate must ask again.
    expect(sessionStorage.getItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`)).toBeNull()
  })

  it("says single-user and unreachable without offering to use them", async () => {
    let answer: DeploymentDiscovery = { status: "none", reason: "single-user" }
    const d = deps({ discover: jest.fn(async () => answer) })
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: "https://one.example" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    expect(await screen.findByTestId("cloud-deployment-result")).toHaveAttribute(
      "data-status",
      "none"
    )
    expect(screen.queryByTestId("cloud-deployment-use")).not.toBeInTheDocument()

    answer = {
      status: "unavailable",
      reason: "unreachable",
      baseUrl: "https://one.example",
      message: "ECONNREFUSED",
    }
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    await waitFor(() =>
      expect(screen.getByTestId("cloud-deployment-result")).toHaveAttribute(
        "data-status",
        "unavailable"
      )
    )
    expect(screen.getByText(/ECONNREFUSED/)).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-deployment-use")).not.toBeInTheDocument()
  })

  it("shows the stored deployment with the session, and signs out through the shared path", async () => {
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.default",
      JSON.stringify({ baseUrl: "https://cloud.example", fingerprint: FP })
    )
    const d = deps({
      storage: { local },
      readState: jest.fn(
        async () =>
          ({
            status: "active",
            session: {} as never,
            identity: { userId: "usr_ada", logtoSubject: "s", displayName: "Ada" },
          }) as CloudSessionState
      ),
    })
    render(<CloudDeploymentCard deps={d} />)
    expect(await screen.findByTestId("cloud-deployment-session")).toHaveTextContent("Ada")
    expect(screen.getByText(FP)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-deployment-sign-out"))
    expect(await screen.findByTestId("cloud-deployment-sign-out-keeps")).toHaveTextContent(
      "account.identity.signOutConfirm.keeps"
    )
    await confirmSignOut()
    await waitFor(() => expect(d.signOut).toHaveBeenCalledWith("acct_a"))
    expect(toast.success).toHaveBeenCalled()
    expect(d.readState).toHaveBeenCalledTimes(2)
  })

  it("deactivates identity inside the default logout commit before it returns", async () => {
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.acct_a",
      JSON.stringify({ baseUrl: "https://cloud.example" })
    )
    const order: string[] = []
    const context = { assertCurrent: jest.fn() }
    jest.mocked(completeSignOut).mockImplementation(async () => {
      order.push("identity")
      return { botLinks: "done", hostLink: "not-applicable" }
    })
    jest.mocked(signOutFromLogto).mockImplementation(async (options) => {
      order.push("clear")
      const detail = await options?.afterClear?.(context)
      order.push("return")
      return {
        hadSession: true,
        cleared: true,
        cleanup: { status: "done", detail },
        endSessionUrl: null,
        refreshTokenRevocation: null,
        accessTokenRevocation: null,
      }
    })
    const { signOut: _unused, ...options } = deps({
      storage: { local },
      readState: async () => ({
        status: "active",
        session: {} as never,
        identity: { userId: "usr_ada", logtoSubject: "s", displayName: "Ada" },
      }),
    })
    render(<CloudDeploymentCard deps={options} />)

    fireEvent.click(await screen.findByRole("button", { name: "account.cloud.deployment.signOut" }))
    await confirmSignOut()

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(signOutFromLogto).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      afterClear: expect.any(Function),
    })
    expect(completeSignOut).toHaveBeenCalledTimes(1)
    expect(completeSignOut).toHaveBeenCalledWith({ localAccountId: "acct_a", ...context })
    expect(order).toEqual(["clear", "identity", "return"])
  })

  it("lets a signed-out profile sign in in-place by withdrawing the offline choice without reloading", async () => {
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.acct_a",
      JSON.stringify({ baseUrl: "https://c.example" })
    )
    sessionStorage.setItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`, "1")
    const d = deps({ storage: { local } })
    render(<CloudDeploymentCard deps={d} />)
    expect(await screen.findByTestId("cloud-deployment-session")).toHaveTextContent("signed-out")
    fireEvent.click(screen.getByTestId("cloud-deployment-sign-in"))
    expect(sessionStorage.getItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`)).toBeNull()
    expect(d.requestSignIn).toHaveBeenCalledWith("acct_a")
    expect(d.reload).not.toHaveBeenCalled()
  })

  it("forgets the deployment here and on the host, and change pre-fills the form", async () => {
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.acct_a",
      JSON.stringify({ baseUrl: "https://c.example" })
    )
    const clearHost = jest.fn(async () => true)
    const d = deps({ storage: { local }, clearHost })
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.click(await screen.findByTestId("cloud-deployment-change"))
    expect(screen.getByTestId("cloud-deployment-url")).toHaveValue("https://c.example")
    fireEvent.click(screen.getByTestId("cloud-deployment-cancel"))
    fireEvent.click(screen.getByTestId("cloud-deployment-forget"))
    expect(screen.getByTestId("cloud-deployment-form")).toBeInTheDocument()
    expect(local.map.has("cognia.cloud.deployment.acct_a")).toBe(false)
    expect(clearHost).toHaveBeenCalledTimes(1)
  })

  it("presents the official account as the default until a gateway replaces it", async () => {
    const local = memory()
    render(
      <CloudDeploymentCard
        deps={deps({ storage: { local }, official: () => officialDeployment({}) })}
      />
    )
    expect(screen.getByTestId("cloud-deployment-official")).toHaveTextContent("official.title")
    expect(screen.getByTestId("cloud-deployment-form")).toBeInTheDocument()

    local.setItem(
      "cognia.cloud.deployment.acct_b",
      JSON.stringify({ baseUrl: "https://c.example" })
    )
    render(
      <CloudDeploymentCard
        deps={deps({
          localAccountId: "acct_b",
          storage: { local },
          official: () => officialDeployment({}),
        })}
      />
    )
    // With a gateway stored, forgetting it is going back to the official account.
    expect(await screen.findByTestId("cloud-deployment-forget")).toHaveTextContent("useOfficial")
  })

  it("asks the typed gateway only, never falling back to the official account", async () => {
    mockDiscoverDeployment.mockResolvedValue(ready as DeploymentDiscovery)
    const { discover: _unused, ...rest } = deps()
    render(<CloudDeploymentCard deps={rest} />)
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: "https://gw.example" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    await screen.findByTestId("cloud-deployment-result")
    expect(mockDiscoverDeployment).toHaveBeenCalledWith(
      expect.objectContaining({ localAccountId: "acct_a", officialFallback: false })
    )
  })

  it("never presents an official answer as this gateway accepting sign-in", async () => {
    const d = deps({
      discover: jest.fn(
        async () =>
          ({
            status: "official",
            deployment: officialDeployment({})!,
            reason: "single-user",
          }) as DeploymentDiscovery
      ),
    })
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: "https://gw.example" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    expect(await screen.findByTestId("cloud-deployment-result")).toHaveAttribute(
      "data-status",
      "none"
    )
    expect(screen.queryByTestId("cloud-deployment-use")).not.toBeInTheDocument()
  })

  it("leaves the official notice out of a build without the official account", () => {
    render(<CloudDeploymentCard deps={deps({ official: () => null })} />)
    expect(screen.queryByTestId("cloud-deployment-official")).not.toBeInTheDocument()
  })

  it("keeps the local forget when the host refuses to forget", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.acct_a",
      JSON.stringify({ baseUrl: "https://c.example" })
    )
    const d = deps({
      storage: { local },
      clearHost: jest.fn(async () => {
        throw new Error("locked")
      }),
    })
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.click(await screen.findByTestId("cloud-deployment-forget"))
    expect(local.map.has("cognia.cloud.deployment.acct_a")).toBe(false)
    await waitFor(() => expect(warn).toHaveBeenCalled())
    warn.mockRestore()
  })

  it("defaults to the active profile and renders plain without the block chrome", () => {
    render(<CloudDeploymentCard frame="plain" deps={{ storage: { local: memory() } }} />)
    const card = screen.getByTestId("cloud-deployment-card")
    expect(card).toHaveAttribute("data-frame", "plain")
    expect(screen.queryByTestId("cloud-deployment-block")).not.toBeInTheDocument()
  })

  /** The dynamic keys `lint:i18n` cannot see. */
  it("has a catalogue entry for every session and result state it can name", () => {
    const deployment = en.cloud.deployment as {
      session: Record<string, string>
      result: { status: Record<string, string> }
    }
    for (const status of [
      "loading",
      "active",
      "signed-out",
      "reauth-required",
      "offline",
      "error",
    ]) {
      expect(deployment.session[status]).toEqual(expect.any(String))
    }
    for (const status of ["ready", "none", "unavailable"]) {
      expect(deployment.result.status[status]).toEqual(expect.any(String))
    }
    expect((en.cloud.provider as Record<string, string>)["feishu-web"]).toEqual(expect.any(String))
  })

  it("names a deployment with no social sign-in, no collaboration service and no policy", async () => {
    const d = deps({
      discover: jest.fn(
        async () =>
          ({
            ...ready,
            social: [],
            collaborationServiceUrl: null,
            registrationPolicy: null,
          }) as DeploymentDiscovery
      ),
    })
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: "https://bare.example" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    const result = await screen.findByTestId("cloud-deployment-result")
    expect(result).toHaveTextContent("account.cloud.deployment.result.providersNone")
    expect(result).toHaveTextContent("account.cloud.deployment.result.collaborationMissing")
    expect(result).not.toHaveTextContent("account.cloud.deployment.result.policy")
    expect(screen.getByTestId("cloud-deployment-use")).toBeInTheDocument()
  })

  it("reports a check that threw as a form error", async () => {
    const d = deps({
      discover: jest.fn(async () => {
        throw new Error("boom")
      }),
    })
    render(<CloudDeploymentCard deps={d} />)
    fireEvent.change(screen.getByTestId("cloud-deployment-url"), {
      target: { value: "https://bare.example" },
    })
    fireEvent.click(screen.getByTestId("cloud-deployment-check"))
    expect(await screen.findByTestId("cloud-deployment-error")).toHaveTextContent("boom")
  })

  it("warns when revocation did not land, opens the end-session URL, and reports a failed sign-out", async () => {
    const { tryOpenUrl } = jest.requireMock("@/lib/native/opener") as { tryOpenUrl: jest.Mock }
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.acct_a",
      JSON.stringify({ baseUrl: "https://c.example" })
    )
    const signOut = jest
      .fn()
      .mockResolvedValueOnce(outcome({ remoteRevocation: "failed" }, "https://logto.example/end"))
      .mockRejectedValueOnce(new Error("network down"))
    const d = deps({
      storage: { local },
      signOut,
      readState: jest.fn(
        async () =>
          ({
            status: "active",
            session: {} as never,
            identity: { userId: "usr_ada", logtoSubject: "s", email: "ada@example.com" },
          }) as CloudSessionState
      ),
    })
    render(<CloudDeploymentCard deps={d} />)
    expect(await screen.findByTestId("cloud-deployment-session")).toHaveTextContent(
      "ada@example.com"
    )
    fireEvent.click(screen.getByTestId("cloud-deployment-sign-out"))
    await confirmSignOut()
    await waitFor(() => expect(toast.warning).toHaveBeenCalled())
    expect(tryOpenUrl).toHaveBeenCalledWith("https://logto.example/end")
    fireEvent.click(screen.getByTestId("cloud-deployment-sign-out"))
    await confirmSignOut()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect((toast.error as jest.Mock).mock.calls[0][0]).toContain("network down")
  })

  it("flags a foreign issuer session, allows offline sign-out, and recovers from session read errors", async () => {
    const local = memory()
    local.setItem(
      "cognia.cloud.deployment.acct_a",
      JSON.stringify({ baseUrl: "https://b.example" })
    )
    const readState = jest
      .fn<Promise<CloudSessionState>, [string]>()
      .mockRejectedValueOnce(new Error("keyring error"))
      .mockResolvedValueOnce({
        status: "active",
        session: { issuer: "https://a.example/oidc" } as never,
        identity: { userId: "usr_a", logtoSubject: "s", displayName: "Ada" },
      })
      .mockResolvedValueOnce({
        status: "offline",
        sessionMetadata: {
          issuer: "https://b.example/oidc",
          clientId: "w",
          resource: "r",
          scopes: [],
        },
      })
    const d = deps({
      storage: { local },
      discover: jest.fn(
        async () =>
          ({
            ...ready,
            config: { oidc: { issuer: "https://b.example/oidc", webClientId: "w", audience: "r" } },
          }) as unknown as DeploymentDiscovery
      ),
      readState,
      signOut: jest.fn(async () =>
        outcome({ remoteRevocation: "unsupported" }, "https://b.example/logout")
      ),
      openUrl: jest.fn(async () => false),
    })
    render(<CloudDeploymentCard deps={d} />)
    expect(await screen.findByTestId("cloud-deployment-session")).toHaveTextContent(
      "session.readFailed(keyring error)"
    )
    fireEvent.click(screen.getByTestId("cloud-deployment-retry-session"))
    expect(await screen.findByTestId("cloud-deployment-session")).toHaveTextContent(
      "session.foreign"
    )
    expect(screen.getByTestId("cloud-deployment-sign-in")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-deployment-sign-out")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("cloud-deployment-sign-out"))
    await confirmSignOut()
    await waitFor(() =>
      expect(screen.getByTestId("cloud-deployment-session")).toHaveTextContent("session.offline")
    )
    expect(screen.getByTestId("cloud-deployment-sign-out")).toBeInTheDocument()
    expect(toast.info).toHaveBeenCalledWith("account.cloud.signOutOutcome.revocationUnsupported")
    expect(toast.warning).toHaveBeenCalledWith(
      "account.cloud.signOutOutcome.partial(account.cloud.signOutOutcome.step.browserSession)",
      {}
    )
  })
})
