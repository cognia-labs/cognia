/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { officialDeployment } from "@/lib/identity/official-deployment"
import { OfficialAccountAccess } from "./official-account-access"
import {
  readAccountAccess,
  endAccountSessions,
  changeRecoveryPasskey,
} from "@/lib/identity/official-account-access"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ dateTime: () => "today" }),
}))
jest.mock("@/lib/identity/official-account-access", () => ({
  readAccountAccess: jest.fn(),
  endAccountSessions: jest.fn(),
  changeRecoveryPasskey: jest.fn(),
}))
jest.mock("@/lib/logto/platform-drivers", () => ({
  platformSignInDrivers: () => ({ drivers: { abandon: jest.fn() } }),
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
const base = { sessions: [here], passkeys: [], activity: [] }

beforeEach(() => {
  jest.clearAllMocks()
})

it("renders the current device and ends only the selected remote login", async () => {
  jest.mocked(readAccountAccess).mockResolvedValue({
    ...base,
    sessions: [here, { ...here, id: "two", current: false, userAgent: "Other browser" }],
  })
  jest.mocked(endAccountSessions).mockResolvedValue(base)
  render(
    <OfficialAccountAccess
      deployment={deployment}
      session={mockSession}
      localAccountId="acct_a"
      onMethodsChanged={jest.fn()}
    />
  )
  expect(await screen.findByText("current")).toBeInTheDocument()
  expect(screen.getByText("Other browser")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "end" }))
  expect(endAccountSessions).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(() => expect(screen.queryByText("Other browser")).not.toBeInTheDocument())
  expect(endAccountSessions).toHaveBeenCalledWith(
    mockSession,
    { sessionId: "two" },
    expect.anything()
  )
  expect(screen.queryByRole("button", { name: "others" })).not.toBeInTheDocument()
})
it("refreshes available social actions after enrollment and shows the notification", async () => {
  jest.mocked(readAccountAccess).mockResolvedValue(base)
  jest.mocked(changeRecoveryPasskey).mockResolvedValue({
    ...base,
    passkeys: [{ id: "pk", name: "Ada", createdAt: now }],
    activity: [{ kind: "passkeyAdded", at: now, id: 1 }],
  })
  const changed = jest.fn()
  render(
    <OfficialAccountAccess
      deployment={deployment}
      session={mockSession}
      localAccountId="acct_a"
      onMethodsChanged={changed}
    />
  )
  fireEvent.click(await screen.findByRole("button", { name: "enroll" }))
  expect(await screen.findByText("Ada")).toBeInTheDocument()
  expect(screen.getByText("events.passkeyAdded")).toBeInTheDocument()
  expect(changed).toHaveBeenCalled()
})
