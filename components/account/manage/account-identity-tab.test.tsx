/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join(",")})` : key
    t.has = () => true
    return t
  },
  useLocale: () => "en",
  // The lock-screen backdrop formats its clock and date through next-intl.
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() },
}))
jest.mock("@/lib/native/opener", () => ({
  openUrl: jest.fn(),
  tryOpenUrl: jest.fn(async () => true),
}))
jest.mock("@/lib/logto/app-session", () => ({
  ...jest.requireActual("@/lib/logto/app-session"),
  signOutFromLogto: jest.fn(async (deps: { afterClear?: () => Promise<unknown> }) => {
    const detail = await deps.afterClear?.()
    return {
      hadSession: true,
      cleared: true,
      cleanup: { status: "done", detail },
      refreshTokenRevocation: null,
      accessTokenRevocation: null,
      endSessionUrl: null,
    }
  }),
}))
jest.mock("@/lib/identity/complete-sign-in", () => ({
  ...jest.requireActual("@/lib/identity/complete-sign-in"),
  completeSignOut: jest.fn(async () => ({ botLinks: "done", hostLink: "not-applicable" })),
}))
jest.mock("@/lib/identity/cloud-session", () => ({
  ...jest.requireActual("@/lib/identity/cloud-session"),
  readCloudSessionState: jest.fn(async () => ({ status: "signed-out" })),
}))

import { toast } from "sonner"
import { tryOpenUrl } from "@/lib/native/opener"
import { signOutFromLogto } from "@/lib/logto/app-session"
import { saveDeploymentSource, forgetDeploymentSource } from "@/lib/identity/deployment-source"
import { completeSignOut } from "@/lib/identity/complete-sign-in"
import { CLOUD_OFFLINE_KEY_PREFIX } from "@/components/account/cloud-sign-in-gate"

jest.mock("@/components/settings/companion/cloud-deployment-card", () => ({
  CloudDeploymentCard: (props: {
    frame?: string
    manageConnectionOnly?: boolean
    deps?: { localAccountId?: string }
  }) => (
    <div
      data-testid="stub-deployment-card"
      data-frame={props.frame}
      data-connection-only={props.manageConnectionOnly}
      data-account={props.deps?.localAccountId}
    />
  ),
}))
let mockServed = "acct_a"
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (
    selector: (state: { unlockedAccountId: string | null; activeAccountId: string }) => unknown
  ) => selector({ unlockedAccountId: mockServed, activeAccountId: mockServed }),
}))
jest.mock("@/components/account/sync/account-sync-section", () => ({
  AccountSyncSection: (props: { account: string }) => (
    <div data-testid="stub-account-sync" data-account={props.account} />
  ),
}))
jest.mock("@/components/account/manage/official-account-access", () => ({
  OfficialAccountAccess: () => <div data-testid="stub-official-access" />,
}))
jest.mock("@/components/account/manage/official-account-deletion", () => ({
  OfficialAccountDeletion: (props: { session: { accessToken: string } }) => (
    <div data-testid="stub-official-deletion" data-token={props.session.accessToken} />
  ),
}))
jest.mock("@/components/account/manage/official-linked-identities", () => ({
  OfficialLinkedIdentities: (props: {
    session: { accessToken: string }
    onLoaded?: (state: unknown) => void
    onChanged?: (state: unknown) => void
  }) => (
    <div data-testid="stub-official-linked-identities" data-token={props.session.accessToken}>
      <button onClick={() => props.onLoaded?.({ identities: [{ providerId: "google" }] })}>
        load links
      </button>
      <button
        onClick={() =>
          props.onChanged?.({ identities: [{ providerId: "google" }, { providerId: "apple" }] })
        }
      >
        link apple
      </button>
      <button onClick={() => props.onChanged?.({ identities: [{ providerId: "apple" }] })}>
        unlink google
      </button>
    </div>
  ),
}))
import type { LocalAccountRecord } from "@/lib/accounts/account-types"
import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"
import { officialDeployment } from "@/lib/identity/official-deployment"
import { IDENTITIES_CLAIM } from "@/lib/identity/issuer-identities"
import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"

import { AccountIdentityTab, type AccountIdentityTabDeps } from "./account-identity-tab"

const account = { id: "acct_a", displayName: "Ada" } as LocalAccountRecord
const deployment: ReadyDeployment = {
  status: "ready",
  baseUrl: "https://host",
  config: { deploymentMode: "multi-tenant", hostId: "h" } as ReadyDeployment["config"],
  social: [],
  collaborationServiceUrl: "https://collab",
  registrationPolicy: null,
  webOrigin: null,
}
const session = {
  issuer: "i",
  clientId: "c",
  resource: "r",
  accessToken: "at",
  scopes: [],
  expiresAt: 5,
}

function outcome(
  steps: CloudSignOutOutcome["steps"],
  endSessionUrl: string | null = null
): CloudSignOutOutcome {
  const all = { binding: "done", hostLink: "done", botLinks: "done", ...steps } as const
  const unfinished = Object.values(all).some((step) => step === "failed" || step === "pending")
  return {
    localAccountId: "acct_a",
    result: unfinished ? "partial" : "completed",
    steps: { ...all, ...(endSessionUrl ? { browserSession: "pending" as const } : {}) },
    state: "signed-out",
    endSessionUrl,
  }
}

function deps(overrides: Partial<AccountIdentityTabDeps> = {}): AccountIdentityTabDeps {
  return {
    readState: jest.fn(async () => ({
      status: "active" as const,
      session,
      identity: {
        userId: "usr_1",
        logtoSubject: "s",
        displayName: "Ada",
        orgId: "org_a",
        orgRole: "owner" as const,
      },
    })),
    discover: jest.fn(async () => deployment),
    listMemberships: jest.fn(async () => ({
      memberships: [
        {
          orgId: "org_a",
          orgName: "Acme",
          userId: "usr_1",
          logtoOrganizationId: "la",
          workspaceCount: 1,
        },
        {
          orgId: "org_b",
          orgName: "Beta",
          userId: "usr_9",
          logtoOrganizationId: "lb",
          workspaceCount: 0,
        },
      ],
    })),
    adopt: jest.fn(async () => ({}) as never),
    signOut: jest.fn(async () => outcome({ remoteRevocation: "failed" }, "https://logto/end")),
    reload: jest.fn(),
    requestSignIn: jest.fn(),
    hostLink: { host: { isDesktop: () => false } },
    ...overrides,
  }
}

async function confirmSignOut() {
  fireEvent.click(await screen.findByTestId("account-identity-sign-out-dialog-confirm"))
}

describe("AccountIdentityTab", () => {
  it("reports failed credential deletion without success or deactivating identity", async () => {
    ;(signOutFromLogto as jest.Mock).mockRejectedValueOnce(new Error("delete denied"))
    render(<AccountIdentityTab account={account} deps={deps({ signOut: undefined })} />)
    fireEvent.click(await screen.findByRole("button", { name: "signOut" }))
    await confirmSignOut()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("failed(delete denied)"))
    expect(toast.success).not.toHaveBeenCalled()
    expect(completeSignOut).not.toHaveBeenCalled()
    expect(screen.getByTestId("account-identity-person")).toHaveTextContent("Ada")
  })
  it("runs default identity cleanup inside the successful credential-clear commit", async () => {
    render(<AccountIdentityTab account={account} deps={deps({ signOut: undefined })} />)
    fireEvent.click(await screen.findByRole("button", { name: "signOut" }))
    await confirmSignOut()
    await waitFor(() =>
      expect(signOutFromLogto).toHaveBeenCalledWith({
        localAccountId: "acct_a",
        afterClear: expect.any(Function),
      })
    )
    expect(completeSignOut).toHaveBeenCalledTimes(1)
    expect(completeSignOut).toHaveBeenCalledWith({ localAccountId: "acct_a" })
  })
  it("shows the person, the current organization by name, and the others with a switch", async () => {
    const d = deps()
    render(<AccountIdentityTab account={account} deps={d} />)
    expect(await screen.findByTestId("account-identity-person")).toHaveTextContent("Ada")
    await waitFor(() =>
      expect(screen.getByTestId("account-identity-org")).toHaveTextContent("Acme")
    )
    expect(screen.getByTestId("account-identity-membership-org_a")).toHaveTextContent("current")
    fireEvent.click(screen.getByTestId("account-identity-switch-org_b"))
    await waitFor(() =>
      expect(d.adopt).toHaveBeenCalledWith(
        deployment,
        session,
        { orgId: "org_b", logtoOrganizationId: "lb", userId: "usr_9" },
        { localAccountId: "acct_a" }
      )
    )
    expect(toast.success).toHaveBeenCalledWith("switched(Beta)")
    expect(d.listMemberships).toHaveBeenCalledWith("https://collab", "at")
  })

  it("previews sign-out impact and does nothing when cancelled", async () => {
    const d = deps()
    render(<AccountIdentityTab account={account} deps={d} />)
    fireEvent.click(await screen.findByTestId("account-identity-sign-out"))
    expect(await screen.findByTestId("account-identity-sign-out-keeps")).toHaveTextContent(
      "signOutConfirm.keeps"
    )
    fireEvent.click(screen.getByTestId("account-identity-sign-out-dialog-cancel"))
    await waitFor(() =>
      expect(screen.queryByTestId("account-identity-sign-out-dialog")).not.toBeInTheDocument()
    )
    expect(d.signOut).not.toHaveBeenCalled()
  })

  it("signs out, names the unconfirmed revocation, ends the issuer session and re-reads", async () => {
    const d = deps()
    render(<AccountIdentityTab account={account} deps={d} />)
    fireEvent.click(await screen.findByTestId("account-identity-sign-out"))
    await confirmSignOut()
    await waitFor(() => expect(d.signOut).toHaveBeenCalledWith("acct_a"))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("partial(step.remoteRevocation)", {})
    )
    expect(tryOpenUrl).toHaveBeenCalledWith("https://logto/end")
    expect(d.readState).toHaveBeenCalledTimes(2)
  })

  it("re-reads after a sign-out that left the binding pending and says it is retried", async () => {
    const d = deps({ signOut: jest.fn(async () => outcome({ binding: "pending" })) })
    render(<AccountIdentityTab account={account} deps={d} />)
    fireEvent.click(await screen.findByTestId("account-identity-sign-out"))
    await confirmSignOut()
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("partial(step.binding)", {
        description: "retriedLater",
      })
    )
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(d.readState).toHaveBeenCalledTimes(2))
  })

  it("announces nothing for a superseded sign-out but still re-reads", async () => {
    const d = deps({
      signOut: jest.fn(async () => ({ ...outcome({}), result: "superseded" as const, steps: {} })),
    })
    render(<AccountIdentityTab account={account} deps={d} />)
    fireEvent.click(await screen.findByTestId("account-identity-sign-out"))
    await confirmSignOut()
    await waitFor(() => expect(d.readState).toHaveBeenCalledTimes(2))
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("shows the desktop host's record and retries it only for the same person", async () => {
    const invokeFn = jest.fn(async (command: string) =>
      command === "account_person" ? null : undefined
    )
    const readState = jest.fn(async () => ({
      status: "active" as const,
      session,
      identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada", orgId: "org_a" },
    }))
    const d = deps({
      readState,
      hostLink: {
        host: { isDesktop: () => true, invokeFn: invokeFn as never },
        readState: async () => ({ status: "signed-out" }),
      },
    })
    render(<AccountIdentityTab account={account} deps={d} />)
    expect(await screen.findByTestId("account-identity-host-link")).toHaveAttribute(
      "data-state",
      "not-linked"
    )
    fireEvent.click(screen.getByTestId("account-identity-host-link-retry"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("hostLink.retryRefused"))
    expect(invokeFn).not.toHaveBeenCalledWith("account_bind_person", expect.anything())
  })

  it("offers sign-out when the kept session is offline or in error, and recovers from load errors", async () => {
    const readState = jest
      .fn()
      .mockRejectedValueOnce(new Error("binding db unreadable"))
      .mockResolvedValueOnce({
        status: "offline" as const,
        sessionMetadata: { issuer: "i", clientId: "c", resource: "r", scopes: [] },
      })
    const d = deps({
      readState,
      signOut: jest.fn(async () =>
        outcome({ remoteRevocation: "unsupported" }, "https://logto/end")
      ),
      openUrl: jest.fn(async () => false),
    })
    render(<AccountIdentityTab account={account} deps={d} />)
    expect(await screen.findByTestId("account-identity-load-error")).toHaveTextContent(
      "loadFailed(binding db unreadable)"
    )
    fireEvent.click(screen.getByTestId("account-identity-retry"))
    const signOutBtn = await screen.findByTestId("account-identity-sign-out")
    expect(screen.queryByTestId("account-identity-sign-in")).not.toBeInTheDocument()
    fireEvent.click(signOutBtn)
    await confirmSignOut()
    await waitFor(() => expect(d.signOut).toHaveBeenCalledWith("acct_a"))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("revocationUnsupported"))
    expect(toast.warning).toHaveBeenCalledWith("partial(step.browserSession)", {})
  })

  it("fences sign-in, sign-out, and organization switching when inspecting an inactive profile", async () => {
    mockServed = "acct_other"
    try {
      const d = deps()
      render(<AccountIdentityTab account={account} deps={d} />)
      expect(await screen.findByTestId("account-identity-inactive-notice")).toBeInTheDocument()
      expect(screen.getByTestId("account-identity-sign-out")).toBeDisabled()
      expect(screen.getByTestId("account-identity-switch-org_b")).toBeDisabled()
      expect(screen.queryByTestId("stub-deployment-card")).not.toBeInTheDocument()
    } finally {
      mockServed = "acct_a"
    }
  })

  it("offers sign-in when signed out on a deployment, forgetting the tab's offline choice without reloading", async () => {
    sessionStorage.setItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`, "1")
    const d = deps({ readState: jest.fn(async () => ({ status: "signed-out" as const })) })
    render(<AccountIdentityTab account={account} deps={d} />)
    expect(await screen.findByTestId("account-identity-signed-out")).toHaveTextContent("signedOut")
    fireEvent.click(screen.getByTestId("account-identity-sign-in"))
    expect(d.requestSignIn).toHaveBeenCalledWith("acct_a")
    expect(d.reload).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`)).toBeNull()
  })

  it("says when there is no deployment to sign in to", async () => {
    const d = deps({
      readState: jest.fn(async () => ({ status: "signed-out" as const })),
      discover: jest.fn(async () => ({ status: "none" as const, reason: "no-host" as const })),
    })
    render(<AccountIdentityTab account={account} deps={d} />)
    await screen.findByTestId("account-identity-signed-out")
    expect(screen.queryByTestId("account-identity-sign-in")).not.toBeInTheDocument()
    expect(screen.getByText("noDeployment")).toBeInTheDocument()
    // The way out is to name a deployment, right here, for this profile.
    const card = screen.getByTestId("stub-deployment-card")
    expect(card).toHaveAttribute("data-frame", "plain")
    expect(card).toHaveAttribute("data-account", "acct_a")
  })

  it("reloads the single profile snapshot after the deployment changes", async () => {
    const readState = jest
      .fn()
      .mockResolvedValueOnce({ status: "signed-out" })
      .mockResolvedValueOnce({
        status: "active",
        session,
        identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada" },
      })
    const { unmount } = render(<AccountIdentityTab account={account} deps={deps({ readState })} />)
    await screen.findByTestId("account-identity-signed-out")
    expect(screen.getByTestId("stub-deployment-card")).toHaveAttribute(
      "data-connection-only",
      "true"
    )
    try {
      act(() => {
        saveDeploymentSource(account.id, { baseUrl: "https://host" })
      })
      expect(await screen.findByTestId("account-identity-person")).toHaveTextContent("Ada")
      expect(readState).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
      forgetDeploymentSource(account.id)
    }
  })

  it("keeps the identity when the membership read fails", async () => {
    const d = deps({
      listMemberships: jest.fn(async () => {
        throw new Error("collab down")
      }),
    })
    render(<AccountIdentityTab account={account} deps={d} />)
    expect(await screen.findByRole("alert")).toHaveTextContent("membershipsFailed(collab down)")
    expect(screen.getByTestId("account-identity-person")).toHaveTextContent("Ada")
  })

  describe("with the official account", () => {
    const official = officialDeployment({})!
    const discoverOfficial = jest.fn(async () => ({
      status: "official" as const,
      deployment: official,
      reason: "single-user" as const,
    }))
    const idToken = `h.${Buffer.from(
      JSON.stringify({
        [IDENTITIES_CLAIM]: [
          { provider: "lark", tenant: "t1", subject: "on_1" },
          { provider: "github", subject: "42" },
        ],
      })
    ).toString("base64url")}.s`
    const activeOfficial = jest.fn(async () => ({
      status: "active" as const,
      session: { ...session, idToken, issuer: official.issuer },
      identity: { userId: "usr_1", logtoSubject: "usr_1", displayName: "Ada" },
    }))

    it("shows the person and their linked sign-ins, no organizations, and the deletion", async () => {
      const d = deps({ discover: discoverOfficial, readState: activeOfficial })
      render(<AccountIdentityTab account={account} deps={d} />)
      expect(await screen.findByTestId("account-identity-person")).toHaveTextContent("Ada")
      expect(screen.getByText("officialTitle")).toBeInTheDocument()
      expect(screen.getByTestId("account-identity-linked")).toHaveTextContent("feishu, github")
      expect(screen.queryByTestId("account-identity-org")).not.toBeInTheDocument()
      expect(screen.queryByText("memberships")).not.toBeInTheDocument()
      expect(d.listMemberships).not.toHaveBeenCalled()
      expect(screen.getByTestId("stub-official-deletion")).toHaveAttribute("data-token", "at")
      // Account sync's section (null itself when the build lacks the feature).
      expect(screen.getByTestId("stub-account-sync")).toHaveAttribute("data-account", "Ada")
      // A self-hosted gateway can still replace the official account.
      expect(screen.getByText("selfHosted")).toBeInTheDocument()
      expect(screen.getByTestId("account-identity-layer-guide")).toBeInTheDocument()
      expect(screen.getByTestId("stub-official-access")).toBeInTheDocument()
      expect(screen.getByTestId("stub-official-linked-identities")).toBeInTheDocument()
      expect(screen.getByTestId("stub-deployment-card")).toBeInTheDocument()
    })

    it("uses the server's linked providers after reads and edits without rereading the original session", async () => {
      const readState = jest.fn(() => activeOfficial())
      render(
        <AccountIdentityTab
          account={account}
          deps={deps({ discover: discoverOfficial, readState })}
        />
      )
      const summary = await screen.findByTestId("account-identity-linked")
      expect(screen.getByText("layerGuide.sync")).toBeInTheDocument()
      expect(screen.getByText("layerGuide.session")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "load links" }))
      expect(summary).toHaveTextContent(/^google$/)
      fireEvent.click(screen.getByRole("button", { name: "link apple" }))
      expect(summary).toHaveTextContent(/^google, apple$/)
      fireEvent.click(screen.getByRole("button", { name: "unlink google" }))
      expect(summary).toHaveTextContent(/^apple$/)
      expect(readState).toHaveBeenCalledTimes(1)
    })

    it("asks the gate for its screen instead of reloading", async () => {
      const requestSignIn = jest.fn()
      const d = deps({
        discover: discoverOfficial,
        readState: jest.fn(async () => ({ status: "signed-out" as const })),
        requestSignIn,
      })
      render(<AccountIdentityTab account={account} deps={d} />)
      fireEvent.click(await screen.findByTestId("account-identity-sign-in"))
      expect(requestSignIn).toHaveBeenCalledWith("acct_a")
      expect(d.reload).not.toHaveBeenCalled()
      expect(screen.queryByTestId("stub-official-deletion")).not.toBeInTheDocument()
    })

    it("does not treat a session from another issuer as the official account", async () => {
      const d = deps({
        discover: discoverOfficial,
        readState: jest.fn(async () => ({
          status: "active" as const,
          // A self-hosted login left behind after its deployment was forgotten.
          session: { ...session, issuer: "https://logto.example/oidc", idToken },
          identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada" },
        })),
      })
      render(<AccountIdentityTab account={account} deps={d} />)
      expect(await screen.findByTestId("account-identity-person")).toHaveTextContent("Ada")
      expect(screen.queryByTestId("account-identity-linked")).not.toBeInTheDocument()
      expect(screen.queryByTestId("stub-official-deletion")).not.toBeInTheDocument()
      expect(screen.queryByTestId("stub-account-sync")).not.toBeInTheDocument()
      expect(screen.getByTestId("account-identity-sign-out")).toBeInTheDocument()
    })

    it("only lets the profile the gate serves ask for the official screen", async () => {
      mockServed = "acct_other"
      try {
        const requestSignIn = jest.fn()
        render(
          <AccountIdentityTab
            account={account}
            deps={deps({
              discover: discoverOfficial,
              readState: jest.fn(async () => ({ status: "signed-out" as const })),
              requestSignIn,
            })}
          />
        )
        const button = await screen.findByTestId("account-identity-sign-in")
        expect(button).toBeDisabled()
        expect(button).toHaveAttribute("title", "signInOtherProfile")
      } finally {
        mockServed = "acct_a"
      }
    })

    it("says so when the issuer reported no linked sign-ins", async () => {
      const d = deps({
        discover: discoverOfficial,
        readState: jest.fn(async () => ({
          status: "active" as const,
          session: { ...session, issuer: official.issuer },
          identity: { userId: "usr_1", logtoSubject: "usr_1" },
        })),
      })
      render(<AccountIdentityTab account={account} deps={d} />)
      expect(await screen.findByTestId("account-identity-linked")).toHaveTextContent("linkedNone")
    })
  })
})
