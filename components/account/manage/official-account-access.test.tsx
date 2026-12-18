/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { officialDeployment } from "@/lib/identity/official-deployment"
import { OfficialIdentityLinkError } from "@/lib/identity/official-linked-identities"
import { LogtoSignInCancelled } from "@/lib/logto/capacitor-drivers"
import { OfficialAccountAccess } from "./official-account-access"
import {
  AccountAccessError,
  readAccountAccess,
  endAccountSessions,
  changeRecoveryPasskey,
  type AccountAccessSnapshot,
} from "@/lib/identity/official-account-access"
import {
  fetchOfficialAccountConfig,
  type OfficialAccountRuntimeConfig,
} from "@/lib/identity/official-account-config"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ dateTime: () => "today" }),
}))
jest.mock("@/lib/identity/official-account-access", () => ({
  ...jest.requireActual("@/lib/identity/official-account-access"),
  readAccountAccess: jest.fn(),
  endAccountSessions: jest.fn(),
  changeRecoveryPasskey: jest.fn(),
}))
jest.mock("@/lib/identity/official-account-config", () => ({
  ...jest.requireActual("@/lib/identity/official-account-config"),
  fetchOfficialAccountConfig: jest.fn(),
}))
const mockAbandon = jest.fn()
jest.mock("@/lib/logto/platform-drivers", () => ({
  platformSignInDrivers: () => ({ drivers: { abandon: mockAbandon } }),
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ captureAccountScope: () => () => {} }))
jest.mock("@/lib/identity/cloud-session", () => ({
  readCloudSessionState: async () => ({ status: "active", session: mockSession }),
}))
const deployment = officialDeployment({})!
const mockSession = {
  issuer: deployment.issuer,
  clientId: deployment.webClientId,
  accessToken: "h." + Buffer.from(JSON.stringify({ sub: "usr_ada" })).toString("base64url") + ".s",
  scopes: [],
  resource: deployment.audience,
}
const now = new Date().toISOString()
const here = {
  id: "one",
  userAgent: null,
  current: true,
  createdAt: now,
  lastActiveAt: now,
  expiresAt: now,
}
const two = { ...here, id: "two", current: false, userAgent: "Other browser" }
const three = { ...here, id: "three", current: false, userAgent: "Third browser" }
const base: AccountAccessSnapshot = { sessions: [here], passkeys: [], activity: [] }
const passkey = { id: "pk", name: "Ada", createdAt: now }

function renderAccess(onMethodsChanged = jest.fn()) {
  render(
    <OfficialAccountAccess
      deployment={deployment}
      session={mockSession}
      localAccountId="acct_a"
      onMethodsChanged={onMethodsChanged}
    />
  )
  return onMethodsChanged
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(fetchOfficialAccountConfig)
    .mockResolvedValue({ providers: [], passkeyRecovery: true })
})

describe("logins", () => {
  it("ends only the selected remote login, then reads the list again", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, sessions: [here, two, three] })
      .mockResolvedValueOnce({ ...base, sessions: [here, three] })
    jest.mocked(endAccountSessions).mockResolvedValue({ ...base, sessions: [here, three] })
    renderAccess()
    expect(await screen.findByText("current")).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole("button", { name: "end" })[0])
    expect(endAccountSessions).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(screen.queryByText("Other browser")).not.toBeInTheDocument())
    expect(screen.getByText("Third browser")).toBeInTheDocument()
    expect(endAccountSessions).toHaveBeenCalledTimes(1)
    expect(endAccountSessions).toHaveBeenCalledWith(
      mockSession,
      { sessionId: "two" },
      expect.anything()
    )
    expect(readAccountAccess).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("official-access-notice")).toHaveTextContent("ended")
  })

  it("ends all other logins with one request and reads the list again", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, sessions: [here, two, three] })
      .mockResolvedValueOnce(base)
    jest.mocked(endAccountSessions).mockResolvedValue(base)
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "others" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(screen.queryByText("Third browser")).not.toBeInTheDocument())
    expect(endAccountSessions).toHaveBeenCalledTimes(1)
    expect(endAccountSessions).toHaveBeenCalledWith(
      mockSession,
      { others: true },
      expect.anything()
    )
    expect(readAccountAccess).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("button", { name: "others" })).not.toBeInTheDocument()
  })

  it("reads again when the login was already gone (404)", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, sessions: [here, two] })
      .mockResolvedValueOnce(base)
    jest.mocked(endAccountSessions).mockRejectedValue(new AccountAccessError("stale"))
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "end" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByTestId("official-access-notice")).toHaveTextContent("alreadyEnded")
    expect(screen.queryByText("Other browser")).not.toBeInTheDocument()
    expect(endAccountSessions).toHaveBeenCalledTimes(1)
    expect(readAccountAccess).toHaveBeenCalledTimes(2)
  })

  it("reads again, and never resends, when the answer to ending a login was lost", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, sessions: [here, two] })
      .mockResolvedValueOnce({ ...base, sessions: [here, two] })
    jest.mocked(endAccountSessions).mockRejectedValue(new AccountAccessError("unconfirmed"))
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "end" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByTestId("official-access-notice")).toHaveTextContent("unconfirmed")
    expect(screen.getByText("Other browser")).toBeInTheDocument()
    expect(endAccountSessions).toHaveBeenCalledTimes(1)
    expect(readAccountAccess).toHaveBeenCalledTimes(2)
  })

  it("says so when there are no logins to show", async () => {
    jest.mocked(readAccountAccess).mockResolvedValue({ ...base, sessions: [] })
    renderAccess()
    expect(await screen.findByTestId("official-access-no-sessions")).toHaveTextContent("noSessions")
    expect(screen.queryByRole("button", { name: "others" })).not.toBeInTheDocument()
  })
})

describe("read failures", () => {
  it("shows 'not supported yet' without any controls on an issuer that predates it (404)", async () => {
    jest.mocked(readAccountAccess).mockRejectedValue(new AccountAccessError("unsupported"))
    renderAccess()
    expect(await screen.findByTestId("official-access-unsupported")).toHaveTextContent(
      "error.unsupported"
    )
    expect(screen.queryAllByRole("button")).toHaveLength(0)
  })

  it("asks to sign in again on 401/403", async () => {
    jest.mocked(readAccountAccess).mockRejectedValue(new AccountAccessError("expired"))
    renderAccess()
    expect(await screen.findByTestId("official-access-read-failure")).toHaveTextContent(
      "error.expired"
    )
    expect(screen.queryByTestId("official-access-retry")).toBeNull()
    expect(screen.queryByText("current")).toBeNull()
  })

  it("shows an offline read with a manual retry and does not retry on its own", async () => {
    jest
      .mocked(readAccountAccess)
      .mockRejectedValueOnce(new AccountAccessError("offline"))
      .mockResolvedValueOnce(base)
    renderAccess()
    expect(await screen.findByTestId("official-access-read-failure")).toHaveTextContent(
      "error.offline"
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readAccountAccess).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("official-access-retry"))
    expect(await screen.findByText("current")).toBeInTheDocument()
    expect(screen.queryByTestId("official-access-read-failure")).toBeNull()
  })

  it("names any other failure with a retry", async () => {
    jest.mocked(readAccountAccess).mockRejectedValue(new AccountAccessError("failed"))
    renderAccess()
    expect(await screen.findByTestId("official-access-read-failure")).toHaveTextContent(
      "error.failed"
    )
    expect(screen.getByTestId("official-access-retry")).toBeInTheDocument()
  })
})

describe("recovery passkeys", () => {
  it("offers enrollment and removal only when the live config advertises recovery", async () => {
    jest.mocked(readAccountAccess).mockResolvedValue({ ...base, passkeys: [passkey] })
    renderAccess()
    const recovery = await screen.findByTestId("official-access-recovery")
    expect(within(recovery).getByText("explain")).toBeInTheDocument()
    expect(within(recovery).getByRole("button", { name: "enroll" })).toBeInTheDocument()
    expect(within(recovery).getByRole("button", { name: "remove" })).toBeInTheDocument()
    expect(fetchOfficialAccountConfig).toHaveBeenCalledWith(deployment, {
      forceRefresh: true,
      signal: expect.any(AbortSignal),
    })
  })

  it.each<[string, OfficialAccountRuntimeConfig | null, string]>([
    ["a missing flag", { providers: [] }, "recoveryNotOffered"],
    ["false", { providers: [], passkeyRecovery: false }, "recoveryNotOffered"],
    ["an unreachable config", null, "recoveryUnknown"],
  ])("promises nothing for %s", async (_label, config, text) => {
    jest.mocked(fetchOfficialAccountConfig).mockResolvedValue(config)
    jest.mocked(readAccountAccess).mockResolvedValue({ ...base, passkeys: [passkey] })
    renderAccess()
    expect(await screen.findByTestId("official-access-recovery-off")).toHaveTextContent(text)
    expect(screen.queryByTestId("official-access-recovery")).toBeNull()
    expect(screen.queryByText("explain")).toBeNull()
    expect(screen.queryByRole("button", { name: "enroll" })).toBeNull()
    expect(screen.queryByRole("button", { name: "remove" })).toBeNull()
  })

  it("refreshes available sign-in methods after enrollment and shows the notification", async () => {
    jest.mocked(readAccountAccess).mockResolvedValue(base)
    jest.mocked(changeRecoveryPasskey).mockResolvedValue({
      ...base,
      passkeys: [passkey],
      activity: [{ kind: "passkeyAdded", at: now, id: 1 }],
    })
    const changed = renderAccess()
    expect(await screen.findByText("noPasskeys")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "enroll" }))
    expect(await screen.findByText("Ada")).toBeInTheDocument()
    expect(screen.getByText("events.passkeyAdded")).toBeInTheDocument()
    expect(screen.getByTestId("official-access-notice")).toHaveTextContent("enrolled")
    expect(changed).toHaveBeenCalled()
  })

  it("does not report an enrollment that added no new passkey", async () => {
    jest.mocked(readAccountAccess).mockResolvedValue({ ...base, passkeys: [passkey] })
    jest.mocked(changeRecoveryPasskey).mockResolvedValue({ ...base, passkeys: [passkey] })
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "enroll" }))
    expect(await screen.findByTestId("official-access-action-error")).toHaveTextContent(
      "error.failed"
    )
    expect(screen.queryByTestId("official-access-notice")).toBeNull()
  })

  it("removes a passkey, then reads the list again", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, passkeys: [passkey] })
      .mockResolvedValueOnce(base)
    jest.mocked(changeRecoveryPasskey).mockResolvedValue(base)
    const changed = renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "remove" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByTestId("official-access-notice")).toHaveTextContent("removed")
    expect(changeRecoveryPasskey).toHaveBeenCalledTimes(1)
    expect(changeRecoveryPasskey).toHaveBeenCalledWith(
      deployment,
      mockSession,
      expect.anything(),
      { passkeyId: "pk" },
      expect.anything()
    )
    expect(readAccountAccess).toHaveBeenCalledTimes(2)
    expect(screen.queryByText("Ada")).toBeNull()
    expect(changed).toHaveBeenCalled()
  })

  it("tells a last sign-in method from a passkey that is already gone (both 409)", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, passkeys: [passkey] })
      .mockResolvedValueOnce({ ...base, passkeys: [passkey] })
    jest.mocked(changeRecoveryPasskey).mockRejectedValue(new AccountAccessError("lastMethod"))
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "remove" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByTestId("official-access-action-error")).toHaveTextContent(
      "error.lastMethod"
    )
    expect(screen.getByText("Ada")).toBeInTheDocument()
  })

  it("reports a passkey that was already removed elsewhere", async () => {
    jest
      .mocked(readAccountAccess)
      .mockResolvedValueOnce({ ...base, passkeys: [passkey] })
      .mockResolvedValueOnce(base)
    jest.mocked(changeRecoveryPasskey).mockRejectedValue(new AccountAccessError("lastMethod"))
    const changed = renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "remove" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByTestId("official-access-notice")).toHaveTextContent("alreadyRemoved")
    expect(screen.queryByTestId("official-access-action-error")).toBeNull()
    expect(changed).toHaveBeenCalled()
  })

  it("stays quiet when the person cancels the confirming sign-in", async () => {
    jest.mocked(readAccountAccess).mockResolvedValue({ ...base, passkeys: [passkey] })
    jest.mocked(changeRecoveryPasskey).mockRejectedValue(new LogtoSignInCancelled("closed"))
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "remove" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(mockAbandon).toHaveBeenCalled())
    expect(screen.queryByTestId("official-access-action-error")).toBeNull()
    expect(screen.queryByTestId("official-access-read-failure")).toBeNull()
    expect(screen.getByText("Ada")).toBeInTheDocument()
  })

  it("names a confirmation by somebody else", async () => {
    jest.mocked(readAccountAccess).mockResolvedValue({ ...base, passkeys: [passkey] })
    jest
      .mocked(changeRecoveryPasskey)
      .mockRejectedValue(new OfficialIdentityLinkError("different-person", "x"))
    renderAccess()
    fireEvent.click(await screen.findByRole("button", { name: "remove" }))
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByTestId("official-access-action-error")).toHaveTextContent(
      "error.differentPerson"
    )
  })
})
