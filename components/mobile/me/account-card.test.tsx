/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"

import type { OrgSwitchSnapshot } from "@/lib/identity/org-switch"
import { officialDeployment } from "@/lib/identity/official-deployment"
import type { AnthropicCredentialData, SubscriptionUsageRow } from "@cognia/plugin-contract/types/subscription/index"

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const credentialRef: { current: AnthropicCredentialData | null } = { current: null }
const usageRef: { current: SubscriptionUsageRow | null } = { current: null }

jest.mock("@/lib/subscription/anthropic/hooks", () => ({
  useActiveAnthropicCredential: () => ({
    activeAccountId: credentialRef.current ? "acc-1" : null,
    credential: credentialRef.current,
    loading: false,
    reload: jest.fn(async () => undefined),
    refresh: jest.fn(async () => null),
    signOut: jest.fn(async () => undefined),
  }),
  useAnthropicUsage: () => ({
    rows: usageRef.current ? [usageRef.current] : [],
    latest: usageRef.current,
    loading: false,
  }),
}))

const profileRef: { current: { displayName?: string; avatarDataUrl?: string } } = { current: {} }

jest.mock("@/lib/profile/use-user-profile", () => ({
  useUserProfile: () => {
    const custom = profileRef.current.displayName?.trim()
    return {
      profile: profileRef.current,
      loaded: true,
      resolvedDisplayName: custom || null,
      resolvedAvatarUrl: profileRef.current.avatarDataUrl || null,
      email: credentialRef.current?.email ?? "",
      credentialLoading: false,
      save: jest.fn(async () => undefined),
    }
  },
}))

let mockAccounts: Array<{ id: string; displayName: string }> = []
let mockActiveAccountId: string | null = null

jest.mock("@/stores/account/account-store", () => ({
  selectActiveAccount: (state: {
    accounts: Array<{ id: string; displayName: string }>
    activeAccountId: string | null
  }) => state.accounts.find((a) => a.id === state.activeAccountId) ?? null,
  useAccountStore: (
    selector: (state: {
      accounts: Array<{ id: string; displayName: string }>
      activeAccountId: string | null
      unlockedAccountId: string | null
    }) => unknown
  ) =>
    selector({
      accounts: mockAccounts,
      activeAccountId: mockActiveAccountId,
      unlockedAccountId: mockActiveAccountId,
    }),
}))

const loadSnapshotMock = jest.fn<Promise<OrgSwitchSnapshot>, [string]>()
jest.mock("@/lib/identity/org-switch", () => ({
  loadOrgSwitchSnapshot: (localAccountId: string) => loadSnapshotMock(localAccountId),
}))

import { AccountCard } from "./account-card"

const OFFICIAL = officialDeployment({
  enabled: "1",
  issuer: "https://id.cognia.cn/api/auth",
  audience: "https://sync.cognia.cn",
})!

const PRO_CRED: AnthropicCredentialData = {
  accessToken: "tok",
  refreshToken: "rtok",
  expiresAtMs: Date.now() + 3_600_000,
  mode: "subscription",
  scope: "x",
  email: "ada@anthropic.example",
  plan: "pro",
  storedAtMs: Date.now(),
}

beforeEach(() => {
  credentialRef.current = null
  usageRef.current = null
  profileRef.current = {}
  mockAccounts = []
  mockActiveAccountId = null
  loadSnapshotMock.mockReset()
  loadSnapshotMock.mockResolvedValue({
    discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
    state: { status: "signed-out" },
    memberships: null,
    membershipsError: null,
  })
})

async function renderCard() {
  const result = render(<AccountCard />)
  await act(async () => {
    await Promise.resolve()
  })
  return result
}

describe("<AccountCard />", () => {
  it("shows local-only Cognia state and links to /me/cloud-account without claiming an Anthropic account is missing", async () => {
    await renderCard()
    expect(screen.getByTestId("account-card-name")).toHaveTextContent("Signed-out")
    expect(screen.getByTestId("account-card-cloud-status")).toHaveTextContent("Local only")
    expect(screen.getByTestId("account-card-cloud-hint")).toHaveTextContent(
      "Tap to sign in to Cognia Cloud or a self-hosted server"
    )
    expect(screen.getByTestId("account-card-cloud-link")).toHaveAttribute(
      "href",
      "/me/cloud-account"
    )
    expect(screen.queryByTestId("account-card-subscription")).toBeNull()
  })

  it("shows a person glyph, not placeholder initials, when no name is available", async () => {
    await renderCard()
    const placeholder = screen.getByTestId("account-card-avatar-placeholder")
    expect(placeholder).not.toHaveTextContent("SI")
    expect(placeholder.querySelector("svg")).not.toBeNull()
  })

  it("displays active Cognia Cloud identity and email even without an Anthropic model subscription (G1/G9)", async () => {
    mockAccounts = [{ id: "acct_a", displayName: "Work Phone" }]
    mockActiveAccountId = "acct_a"
    loadSnapshotMock.mockResolvedValue({
      discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
      state: {
        status: "active",
        session: {
          issuer: OFFICIAL.issuer,
          clientId: OFFICIAL.nativeClientId,
          resource: OFFICIAL.audience,
          scopes: ["openid"],
          accessToken: "tok",
          expiresAt: Date.now() + 3_600_000,
        },
        identity: {
          userId: "usr_ada",
          logtoSubject: "sub_ada",
          displayName: "Ada Lovelace",
          email: "ada@cognia.example",
        },
      },
      memberships: null,
      membershipsError: null,
    })

    await renderCard()
    expect(screen.getByTestId("account-card-name")).toHaveTextContent("Ada Lovelace")
    expect(screen.getByTestId("account-card-cloud-status")).toHaveTextContent("Cognia Cloud")
    expect(screen.getByTestId("account-card-email")).toHaveTextContent("ada@cognia.example")
    expect(screen.getByText("AL")).toBeInTheDocument()
    expect(screen.queryByTestId("account-card-subscription")).toBeNull()
  })

  it("shows reauth-required warning status when the Cognia session needs renewal", async () => {
    mockAccounts = [{ id: "acct_a", displayName: "Work Phone" }]
    mockActiveAccountId = "acct_a"
    loadSnapshotMock.mockResolvedValue({
      discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
      state: { status: "reauth-required", reason: "expired", sessionMetadata: null },
      memberships: null,
      membershipsError: null,
    })

    await renderCard()
    expect(screen.getByTestId("account-card-name")).toHaveTextContent("Work Phone")
    expect(screen.getByTestId("account-card-cloud-status")).toHaveTextContent("Sign in again")
    expect(screen.getByTestId("account-card-cloud-hint")).toHaveTextContent(
      "Your Cognia session needs to be renewed"
    )
  })

  it("prefers custom profile display name and avatar image over fallback names", async () => {
    mockAccounts = [{ id: "acct_a", displayName: "Work Phone" }]
    mockActiveAccountId = "acct_a"
    profileRef.current = {
      displayName: "Custom Max",
      avatarDataUrl: "data:image/webp;base64,AA",
    }
    const { rerender } = await renderCard()
    expect(screen.getByTestId("account-card-name")).toHaveTextContent("Custom Max")
    expect(screen.getByTestId("account-card-avatar-img")).toHaveAttribute(
      "src",
      "data:image/webp;base64,AA"
    )

    profileRef.current = { displayName: "Custom Max" }
    rerender(<AccountCard />)
    expect(screen.queryByTestId("account-card-avatar-img")).toBeNull()
    expect(screen.getByText("CM")).toBeInTheDocument()
  })

  it("renders a separate model subscription strip linking to /me/subscription with 5h/7d quota bars when active", async () => {
    credentialRef.current = PRO_CRED
    usageRef.current = {
      fetchedAt: Date.now(),
      source: "passive",
      status: "allowed",
      representativeClaim: "five_hour",
      fiveHour: { utilization: 0.64, resetAt: Date.now() + 2 * 3_600_000, status: "allowed" },
      sevenDay: { utilization: 0.22, resetAt: Date.now() + 4 * 24 * 3_600_000, status: "allowed" },
      fallbackPercentage: null,
      overageDisabledReason: null,
      rawHeaders: {},
    }

    await renderCard()
    const subLink = screen.getByTestId("account-card-subscription")
    expect(subLink).toHaveAttribute("href", "/me/subscription")
    expect(screen.getByTestId("account-card-plan")).toHaveTextContent("PRO")
    expect(screen.getByTestId("account-card-subscription-email")).toHaveTextContent(
      "ada@anthropic.example"
    )
    const progressBars = screen.getAllByRole("progressbar")
    expect(progressBars).toHaveLength(2)
    expect(progressBars[0]).toHaveAttribute("aria-label", "5-hour quota")
    expect(progressBars[1]).toHaveAttribute("aria-label", "7-day quota")
  })
})
