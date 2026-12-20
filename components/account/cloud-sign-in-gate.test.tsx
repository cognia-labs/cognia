/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join(",")})` : key
    t.has = () => true
    return t
  },
  // The lock-screen backdrop formats its clock and date through next-intl.
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
  useLocale: () => "en",
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), info: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
// The profiles dialog reads the whole account store; the gate only opens it.
jest.mock("./account-manage-dialog", () => ({
  AccountManageDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="account-manage-dialog" /> : null,
}))
jest.mock("next/navigation", () => ({ usePathname: () => "/" }))
jest.mock("@/lib/accounts/active-account-id", () => ({
  ...jest.requireActual("@/lib/accounts/active-account-id"),
  captureAccountScope: jest.fn(() => () => {}),
}))
jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: () => "main",
  isSecondaryOverlayRole: () => false,
}))
const abandonPopup = jest.fn()
jest.mock("@/lib/logto/web-popup", () => ({
  createLogtoWebPopupDrivers: () => ({
    openUrl: jest.fn(),
    waitForCode: jest.fn(),
    abandon: () => abandonPopup(),
  }),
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
      refreshTokenRevocation: null,
      accessTokenRevocation: null,
      endSessionUrl: null,
      cleanup: { status: "done", detail },
    }
  }),
}))
jest.mock("@/lib/identity/complete-sign-in", () => ({
  ...jest.requireActual("@/lib/identity/complete-sign-in"),
  completeSignOut: jest.fn(async () => ({ botLinks: "done", hostLink: "not-applicable" })),
}))
jest.mock("@/lib/accounts/desktop-local-account", () => ({
  ...jest.requireActual("@/lib/accounts/desktop-local-account"),
  unlocksWithoutPrompt: jest.fn(
    (account: { protection?: string; rememberOnDevice?: boolean } | null | undefined) =>
      account?.protection === "device" || account?.rememberOnDevice === true
  ),
}))
jest.mock("@/lib/logto/capacitor-drivers", () => ({
  ...jest.requireActual("@/lib/logto/capacitor-drivers"),
  createLogtoCapacitorDrivers: () => ({ flavour: "capacitor" }),
}))

let mockStore: {
  loaded: boolean
  locked: boolean
  unlockedAccountId: string | null
  activeAccountId: string | null
  accounts?: Array<{
    id: string
    displayName: string
    protection?: "device" | "password"
    rememberOnDevice?: boolean
  }>
  switchAccount?: (id: string) => Promise<void>
} = {
  loaded: true,
  locked: false,
  unlockedAccountId: "acct_a",
  activeAccountId: "acct_a",
}
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (state: typeof mockStore) => unknown) => selector(mockStore),
}))

import { toast } from "sonner"

import { CollabError } from "@/lib/collab/client"
import { UserBindingError } from "@/lib/identity/user-binding"
import { SignInIncompleteError } from "@/lib/identity/auth-operation"
import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"
import type { PersonalSignIn } from "@/lib/identity/personal-sign-in"
import { signOutFromLogto } from "@/lib/logto/app-session"
import { completeSignOut } from "@/lib/identity/complete-sign-in"
import { publishLogtoDeepLinkCallback } from "@/lib/logto/deep-link-callback"
import { forgetDeploymentSource, saveDeploymentSource } from "@/lib/identity/deployment-source"
import {
  CLOUD_OFFLINE_KEY_PREFIX,
  CloudSignInGate,
  forgetOfflineChoice,
  hasChosenOffline,
  type CloudSignInGateDeps,
} from "./cloud-sign-in-gate"
import type { DeploymentDiscovery, ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"
import {
  OFFICIAL_PROMPT_KEY_PREFIX,
  readOfficialPromptDecision,
  recordOfficialPromptDecision,
} from "@/lib/identity/official-sign-in-prompt"
import { requestCloudSignIn } from "@/lib/identity/sign-in-request"
import { rememberPendingInvitation } from "@/lib/identity/pending-invitation"
import type { LogtoSession } from "@/lib/logto/client"

const deployment: ReadyDeployment = {
  status: "ready",
  baseUrl: "https://host.example",
  config: {
    deploymentMode: "multi-tenant",
    hostId: "h",
    oidc: { issuer: "https://logto.example/oidc", webClientId: "w", audience: "a", scopes: [] },
  } as unknown as ReadyDeployment["config"],
  social: [{ provider: "github", directSignIn: "social:github" }],
  collaborationServiceUrl: "https://collab.example",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: null,
}

const session: LogtoSession = {
  issuer: "https://logto.example/oidc",
  clientId: "w",
  resource: "a",
  accessToken: "at",
  refreshToken: "rt",
  scopes: [],
}

function signOutOutcome(
  steps: CloudSignOutOutcome["steps"] = {
    binding: "done",
    botLinks: "done",
    hostLink: "not-applicable",
    remoteRevocation: "done",
    browserSession: "not-applicable",
  },
  result: CloudSignOutOutcome["result"] = "completed"
): CloudSignOutOutcome {
  return { localAccountId: "acct_a", result, steps, state: "signed-out", endSessionUrl: null }
}

function deps(overrides: Partial<CloudSignInGateDeps> = {}): CloudSignInGateDeps {
  return {
    discover: jest.fn(async () => deployment),
    readState: jest.fn(async () => ({ status: "signed-out" as const })),
    signIn: jest.fn(async () => session),
    settle: jest.fn(async () => ({ outcome: "adopted" as const, adopted: {} as never })),
    adopt: jest.fn(async () => ({}) as never),
    claim: jest.fn(async () => ({}) as never),
    redeem: jest.fn(async () => ({}) as never),
    signOut: jest.fn(async () => signOutOutcome()),
    reconcile: jest.fn(async () => "nothing-to-do" as const),
    profile: "cloud-companion",
    ...overrides,
  }
}

function renderGate(d: CloudSignInGateDeps) {
  return render(
    <CloudSignInGate deps={d}>
      <div data-testid="app" />
    </CloudSignInGate>
  )
}

beforeEach(() => {
  jest.mocked(toast.success).mockClear()
  jest.mocked(toast.info).mockClear()
  jest.mocked(toast.warning).mockClear()
  jest.mocked(toast.error).mockClear()
  sessionStorage.clear()
  localStorage.clear()
  mockStore = {
    loaded: true,
    locked: false,
    unlockedAccountId: "acct_a",
    activeAccountId: "acct_a",
  }
})

describe("CloudSignInGate", () => {
  it("deactivates identity inside the default logout commit, without late cleanup", async () => {
    renderGate(
      deps({
        signOut: undefined,
        readState: async () => ({
          status: "active",
          session,
          identity: { userId: "usr_a", logtoSubject: "s", displayName: "Ada" },
        }),
        settle: async () => ({ outcome: "unaffiliated" as const }),
      })
    )
    fireEvent.click(await screen.findByRole("button", { name: "signOut" }))
    await waitFor(() =>
      expect(signOutFromLogto).toHaveBeenCalledWith({
        localAccountId: "acct_a",
        afterClear: expect.any(Function),
      })
    )
    expect(completeSignOut).toHaveBeenCalledTimes(1)
    expect(completeSignOut).toHaveBeenCalledWith({ localAccountId: "acct_a" })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("completed"))
  })

  it("renders the reauthentication reason for a mismatched profile owner", async () => {
    renderGate(
      deps({
        readState: async () => ({
          status: "reauth-required",
          reason: "binding-mismatch",
          sessionMetadata: null,
        }),
      })
    )
    expect(await screen.findByText("reauth.binding-mismatch")).toBeInTheDocument()
  })
  it("does not interrupt local development with deployment login", () => {
    const environment = jest.replaceProperty(process, "env", {
      ...process.env,
      NODE_ENV: "development",
      NEXT_PUBLIC_ACCOUNT_GATE: "0",
    })
    try {
      const d = deps({ profile: "desktop" })
      renderGate(d)
      expect(screen.getByTestId("app")).toBeInTheDocument()
      expect(d.discover).not.toHaveBeenCalled()
    } finally {
      environment.restore()
    }
  })

  it("allows development to explicitly exercise deployment login", async () => {
    const environment = jest.replaceProperty(process, "env", {
      ...process.env,
      NODE_ENV: "development",
      NEXT_PUBLIC_ACCOUNT_GATE: "1",
    })
    try {
      renderGate(deps())
      expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
      expect(screen.queryByTestId("app")).not.toBeInTheDocument()
    } finally {
      environment.restore()
    }
  })

  it.each([
    "/lark/workbench",
    "/lark/workbench/",
    "/lark/workbench.html",
    "/lark/entry",
    "/lark/entry/",
    "/lark/entry.html",
    "/lark/shortcut",
    "/lark/shortcut/",
    "/lark/shortcut.html",
  ])("lets the Feishu entry choose personal or team authentication at %s", (pathname) => {
    window.history.replaceState(null, "", `${pathname}#lark_session=token`)
    const d = deps({ pathname })
    renderGate(d)
    expect(screen.getByTestId("app")).toBeInTheDocument()
    expect(d.discover).not.toHaveBeenCalled()
    expect(window.location.hash).toBe("#lark_session=token")
    window.history.replaceState(null, "", "/")
  })

  // ADR-0037, "The anonymous visitor": a share link is readable without any
  // account, and a web sign-in round-trips through the identity provider,
  // which returns without the link's `#k=` key.
  it.each(["/share/import", "/share/import/", "/share/import.html"])(
    "lets a share link be read without team sign-in at %s",
    async (pathname) => {
      window.history.replaceState(null, "", `${pathname}?c=code#k=key`)
      const d = deps({ pathname })
      renderGate(d)
      expect(screen.getByTestId("app")).toBeInTheDocument()
      // The ungated path settles its phase on a microtask; flush it inside act.
      await act(async () => {})
      expect(screen.getByTestId("app")).toBeInTheDocument()
      expect(d.discover).not.toHaveBeenCalled()
      expect(window.location.hash).toBe("#k=key")
      window.history.replaceState(null, "", "/")
    }
  )

  it("still requires cloud identity next to the share viewer", async () => {
    renderGate(deps({ pathname: "/share/imports" }))
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    expect(screen.queryByTestId("app")).not.toBeInTheDocument()
  })

  it("still requires cloud identity on the normal app and workbench-like paths", async () => {
    const { rerender } = renderGate(deps({ pathname: "/lark/workbench" }))
    rerender(
      <CloudSignInGate deps={deps({ pathname: "/lark/workbench-admin" })}>
        <div data-testid="protected" />
      </CloudSignInGate>
    )
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    expect(screen.queryByTestId("protected")).not.toBeInTheDocument()
  })

  /** Most installs: nothing to sign in to, and the gate is invisible. */
  it("passes straight through when there is no multi-tenant deployment", async () => {
    renderGate(
      deps({
        discover: jest.fn(async () => ({
          status: "none" as const,
          reason: "single-user" as const,
        })),
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("lets a paired phone through when its Host is reachable only over the relay", async () => {
    // The paired Host's auth config cannot be read directly on a build whose
    // native HTTP stack cannot enforce the pin; the relay link the phone does
    // have needs no cloud session, so there is nothing to block on.
    renderGate(
      deps({
        discover: jest.fn(async () => ({
          status: "none" as const,
          reason: "host-link-only" as const,
        })),
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in")).not.toBeInTheDocument()
  })

  it("passes while the profile is locked and on the ungated paths", () => {
    mockStore = { ...mockStore, locked: true }
    renderGate(deps())
    expect(screen.getByTestId("app")).toBeInTheDocument()
    mockStore = { ...mockStore, locked: false }
    render(
      <CloudSignInGate deps={deps({ pathname: "/logto/callback" })}>
        <div data-testid="callback" />
      </CloudSignInGate>
    )
    expect(screen.getByTestId("callback")).toBeInTheDocument()
  })

  it("passes an active session that already has an organization", async () => {
    renderGate(
      deps({
        readState: jest.fn(async () => ({
          status: "active" as const,
          session,
          identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_1" },
        })),
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  describe("an invitation opened by someone already in an organization (F18)", () => {
    const withOrg = () =>
      jest.fn(async () => ({
        status: "active" as const,
        session,
        identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_1" },
      }))

    it("redeems the kept invitation instead of passing straight through", async () => {
      rememberPendingInvitation("Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg")
      const d = deps({ readState: withOrg() })
      renderGate(d)
      expect(await screen.findByTestId("app")).toBeInTheDocument()
      expect(d.settle).toHaveBeenCalledTimes(1)
      expect((d.settle as jest.Mock).mock.calls[0]![1]).toBe(session)
    })

    it("keeps the current organization when redemption fails, with a retry and a way on", async () => {
      rememberPendingInvitation("Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg")
      const settle = jest
        .fn()
        .mockRejectedValueOnce(new CollabError(410, "invitation is no longer available"))
        .mockResolvedValueOnce({ outcome: "adopted" as const, adopted: {} as never })
      const d = deps({ readState: withOrg(), settle })
      renderGate(d)
      expect(await screen.findByTestId("cloud-sign-in-invitation-failed")).toBeInTheDocument()
      expect(screen.getByTestId("cloud-sign-in-error")).toHaveTextContent("error.generic")
      expect(screen.queryByTestId("cloud-sign-in-offline")).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId("cloud-sign-in-invitation-retry"))
      expect(await screen.findByTestId("app")).toBeInTheDocument()
      expect(settle).toHaveBeenCalledTimes(2)
    })

    it("lets the person continue into the organization they already have", async () => {
      rememberPendingInvitation("Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg")
      const d = deps({
        readState: withOrg(),
        settle: jest.fn(async () => {
          throw new CollabError(502, "identity provider")
        }),
      })
      renderGate(d)
      fireEvent.click(await screen.findByTestId("cloud-sign-in-invitation-continue"))
      expect(await screen.findByTestId("app")).toBeInTheDocument()
    })
  })

  it("shows the sign-in screen when signed out, and signs in with the chosen social method", async () => {
    const d = deps()
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    await waitFor(() => expect(d.signIn).toHaveBeenCalled())
    const [dep, method, , options, flowDeps] = (d.signIn as jest.Mock).mock.calls[0]!
    expect(dep).toBe(deployment)
    expect(method).toEqual({ kind: "social", directSignIn: "social:github" })
    expect(options).toEqual({
      redirectUri: `${window.location.origin}/logto/callback`,
      clientKind: "web",
    })
    expect(flowDeps).toEqual({ localAccountId: "acct_a", assertCurrent: expect.any(Function) })
    // Settled as adopted: the app paints.
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("offers the organizations when there are several and adopts the chosen one", async () => {
    const memberships = [
      {
        orgId: "org_a",
        orgName: "A",
        userId: "usr_a",
        logtoOrganizationId: "la",
        workspaceCount: 1,
      },
      {
        orgId: "org_b",
        orgName: "B",
        userId: "usr_b",
        logtoOrganizationId: "lb",
        workspaceCount: 0,
      },
    ]
    const d = deps({
      settle: jest.fn(async () => ({ outcome: "choose" as const, identities: [], memberships })),
    })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-logto"))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-choose-org_b"))
    await waitFor(() =>
      expect(d.adopt).toHaveBeenCalledWith(
        deployment,
        session,
        { orgId: "org_b", logtoOrganizationId: "lb", userId: "usr_b" },
        { localAccountId: "acct_a", assertCurrent: expect.any(Function) }
      )
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("names the person who just signed in on the unaffiliated screen", async () => {
    const idToken = `h.${Buffer.from(JSON.stringify({ sub: "s", name: "Ada Lovelace" })).toString("base64url")}.s`
    const accessToken = `h.${Buffer.from(JSON.stringify({ sub: "s" })).toString("base64url")}.s`
    renderGate(
      deps({
        signIn: jest.fn(async () => ({ ...session, accessToken, idToken })),
        settle: jest.fn(async () => ({ outcome: "unaffiliated" as const, memberships: [] })),
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    expect(await screen.findByTestId("cloud-sign-in-unaffiliated")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-person")).toHaveTextContent("Ada Lovelace")
  })

  it("asks for an invitation or the credential when the person is in no organization", async () => {
    const d = deps({ settle: jest.fn(async () => ({ outcome: "unaffiliated" as const })) })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-logto"))
    expect(await screen.findByTestId("cloud-sign-in-unaffiliated")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-tab-claim"))
    fireEvent.change(screen.getByTestId("cloud-sign-in-credential"), { target: { value: "cred" } })
    fireEvent.change(screen.getByTestId("cloud-sign-in-org-name"), { target: { value: "Acme" } })
    fireEvent.click(screen.getByTestId("cloud-sign-in-claim-submit"))
    await waitFor(() =>
      expect(d.claim).toHaveBeenCalledWith(
        deployment,
        session,
        { credential: "cred", orgName: "Acme" },
        { localAccountId: "acct_a", assertCurrent: expect.any(Function) }
      )
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("translates a refused invitation and stays on the screen", async () => {
    const d = deps({
      settle: jest.fn(async () => ({ outcome: "unaffiliated" as const })),
      redeem: jest.fn(async () => {
        throw new CollabError(404, "no such invitation")
      }),
    })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-logto"))
    await screen.findByTestId("cloud-sign-in-unaffiliated")
    fireEvent.change(screen.getByTestId("cloud-sign-in-token"), {
      target: { value: "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg" },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-redeem-submit"))
    expect(await screen.findByTestId("cloud-sign-in-error")).toHaveTextContent("error.notInvited")
    expect(screen.queryByTestId("app")).not.toBeInTheDocument()
  })

  it("says a targeted invitation is for someone else's verified email (F06)", async () => {
    const d = deps({
      settle: jest.fn(async () => ({ outcome: "unaffiliated" as const })),
      redeem: jest.fn(async () => {
        throw new CollabError(409, "recipient_mismatch", "recipient_mismatch")
      }),
    })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-logto"))
    await screen.findByTestId("cloud-sign-in-unaffiliated")
    fireEvent.change(screen.getByTestId("cloud-sign-in-token"), {
      target: { value: "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg" },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-redeem-submit"))
    expect(await screen.findByTestId("cloud-sign-in-error")).toHaveTextContent(
      "error.invitationRecipient"
    )
  })

  /** The local profile works without the cloud. The choice is kept for the tab. */
  it("lets the person continue offline and remembers it for the tab", async () => {
    renderGate(deps())
    fireEvent.click(await screen.findByTestId("cloud-sign-in-offline"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(sessionStorage.getItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`)).toBe("1")
    renderGate(deps())
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("names the host it could not reach, and passes a kept session that is merely offline", async () => {
    renderGate(
      deps({
        discover: jest.fn(async () => ({
          status: "unavailable" as const,
          reason: "unreachable" as const,
          baseUrl: "https://h",
          message: "down",
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-unavailable")).toBeInTheDocument()

    render(
      <CloudSignInGate
        deps={deps({
          readState: jest.fn(async () => ({
            status: "offline" as const,
            sessionMetadata: {
              issuer: session.issuer,
              clientId: "c",
              resource: "r",
              scopes: [],
            },
          })),
        })}
      >
        <div data-testid="offline-app" />
      </CloudSignInGate>
    )
    expect(await screen.findByTestId("offline-app")).toBeInTheDocument()
  })

  /** G1: the OS hands the deep link back and the wait resolves without a paste. */
  it("on the desktop, a delivered deep link completes the sign-in without pasting", async () => {
    const signIn = jest.fn(
      async (
        _deployment: unknown,
        _method: unknown,
        drivers: { waitForCode: (input: { state: string }) => Promise<unknown> }
      ) => {
        await drivers.waitForCode({ state: "st-1" })
        return session
      }
    )
    renderGate(deps({ profile: "desktop", signIn: signIn as never }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    expect(await screen.findByTestId("cloud-sign-in-code")).toBeInTheDocument()
    publishLogtoDeepLinkCallback({
      kind: "logto_callback",
      code: "c-1",
      state: "st-1",
      error: null,
      raw: "cognia://logto/callback?code=c-1&state=st-1",
    })
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(signIn).toHaveBeenCalledTimes(1)
  })

  it("on the desktop, ignores a deep link for another state and keeps waiting for the active one", async () => {
    const signIn = jest.fn(
      async (
        _deployment: unknown,
        _method: unknown,
        drivers: { waitForCode: (input: { state: string }) => Promise<unknown> }
      ) => {
        await drivers.waitForCode({ state: "st-1" })
        return session
      }
    )
    renderGate(deps({ profile: "desktop", signIn: signIn as never }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    await screen.findByTestId("cloud-sign-in-code")
    publishLogtoDeepLinkCallback({
      kind: "logto_callback",
      code: "c-other",
      state: "someone-else",
      error: null,
      raw: "cognia://logto/callback?code=c-other&state=someone-else",
    })
    expect(screen.queryByTestId("app")).not.toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-code")).toBeInTheDocument()

    publishLogtoDeepLinkCallback({
      kind: "logto_callback",
      code: "c-1",
      state: "st-1",
      error: null,
      raw: "cognia://logto/callback?code=c-1&state=st-1",
    })
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  /** G4: a WebView cannot pop a window, so Capacitor takes the native path. */
  it("on Capacitor, signs in through the in-app browser drivers and the native application", async () => {
    const signIn = jest.fn(async () => session)
    renderGate(
      deps({
        profile: "mobile-companion",
        isCapacitor: () => true,
        signIn: signIn as never,
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(signIn).toHaveBeenCalledWith(
      deployment,
      { kind: "social", directSignIn: "social:github" },
      { flavour: "capacitor" },
      { redirectUri: "cognia://logto/callback", clientKind: "native" },
      { localAccountId: "acct_a", assertCurrent: expect.any(Function) }
    )
  })

  /** ADR-0215 §2: a generic OIDC issuer gets the reverse-domain callback. */
  it.each([
    ["Capacitor", { profile: "mobile-companion" as const, isCapacitor: (): boolean => true }],
    ["the desktop", { profile: "desktop" as const, isCapacitor: (): boolean => false }],
  ])("on %s, a generic OIDC issuer gets the reverse-domain callback", async (_, shell) => {
    const generic: ReadyDeployment = {
      ...deployment,
      config: {
        ...deployment.config,
        oidc: { ...deployment.config.oidc!, issuerKind: "oidc" },
      },
    }
    const signIn = jest.fn(async () => session)
    renderGate(deps({ ...shell, discover: jest.fn(async () => generic), signIn: signIn as never }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(signIn).toHaveBeenCalledWith(
      generic,
      { kind: "social", directSignIn: "social:github" },
      expect.anything(),
      { redirectUri: "cn.cognia.app:/auth/callback", clientKind: "native" },
      { localAccountId: "acct_a", assertCurrent: expect.any(Function) }
    )
  })

  it("says why a lapsed session must be renewed", async () => {
    renderGate(
      deps({
        readState: jest.fn(async () => ({
          status: "reauth-required" as const,
          reason: "expired" as const,
          sessionMetadata: null,
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-reauth-expired")).toBeInTheDocument()
  })

  /**
   * Settings can point a running app at a deployment. The gate must ask that
   * host, not stay passed on the answer it got from the old one.
   */
  it("decides again when the profile chooses a deployment after boot", async () => {
    localStorage.clear()
    let found: Awaited<ReturnType<NonNullable<CloudSignInGateDeps["discover"]>>> = {
      status: "none",
      reason: "single-user",
    }
    const discover = jest.fn(async () => found)
    renderGate(deps({ discover }))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(discover).toHaveBeenCalledTimes(1)

    found = deployment
    saveDeploymentSource("acct_a", { baseUrl: "https://cloud.example" })
    expect(await screen.findByTestId("cloud-sign-in")).toBeInTheDocument()
    expect(discover).toHaveBeenCalledTimes(2)

    found = { status: "none", reason: "single-user" }
    forgetDeploymentSource("acct_a")
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(discover).toHaveBeenCalledTimes(3)
  })

  it("on the desktop, points the host at the discovered deployment before asking", async () => {
    const configureHost = jest.fn(async () => null)
    renderGate(
      deps({
        profile: "desktop",
        configureHost,
        discover: jest.fn(async () => ({ ...deployment, fingerprint: "ab".repeat(32) })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in")).toBeInTheDocument()
    expect(configureHost).toHaveBeenCalledWith({
      gatewayUrl: "https://host.example",
      fingerprint: "ab".repeat(32),
      replace: true,
    })
  })

  it("does not touch a host on a browser or a phone", async () => {
    const configureHost = jest.fn(async () => null)
    renderGate(deps({ profile: "cloud-companion", configureHost }))
    expect(await screen.findByTestId("cloud-sign-in")).toBeInTheDocument()
    expect(configureHost).not.toHaveBeenCalled()
  })

  it("stays live under the E2E build only when the cloud-gate lane asks for it", async () => {
    const previous = {
      e2e: process.env.NEXT_PUBLIC_E2E,
      gate: process.env.NEXT_PUBLIC_E2E_CLOUD_GATE,
    }
    try {
      process.env.NEXT_PUBLIC_E2E = "1"
      delete process.env.NEXT_PUBLIC_E2E_CLOUD_GATE
      const discover = jest.fn(async () => deployment)
      const first = renderGate(deps({ discover }))
      expect(await screen.findByTestId("app")).toBeInTheDocument()
      expect(discover).not.toHaveBeenCalled()
      first.unmount()

      process.env.NEXT_PUBLIC_E2E_CLOUD_GATE = "1"
      renderGate(deps({ discover }))
      expect(await screen.findByTestId("cloud-sign-in")).toBeInTheDocument()
      expect(discover).toHaveBeenCalledTimes(1)
    } finally {
      if (previous.e2e === undefined) delete process.env.NEXT_PUBLIC_E2E
      else process.env.NEXT_PUBLIC_E2E = previous.e2e
      if (previous.gate === undefined) delete process.env.NEXT_PUBLIC_E2E_CLOUD_GATE
      else process.env.NEXT_PUBLIC_E2E_CLOUD_GATE = previous.gate
    }
  })

  it("forgets the tab's offline choice on request", () => {
    sessionStorage.setItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`, "1")
    expect(hasChosenOffline("acct_a")).toBe(true)
    forgetOfflineChoice("acct_a")
    expect(hasChosenOffline("acct_a")).toBe(false)
  })

  it("rejects an active or offline session from a previous deployment without sending its token to the new host", async () => {
    const settle = jest.fn()
    const foreignOrg = renderGate(
      deps({
        settle,
        readState: jest.fn(async () => ({
          status: "active" as const,
          session: { ...session, issuer: "https://old-deployment.example/oidc" },
          identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_old" },
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    expect(screen.queryByTestId("app")).not.toBeInTheDocument()
    expect(settle).not.toHaveBeenCalled()
    foreignOrg.unmount()

    const foreignPlain = renderGate(
      deps({
        settle,
        readState: jest.fn(async () => ({
          status: "active" as const,
          session: { ...session, issuer: "https://old-deployment.example/oidc" },
          identity: { userId: "usr_1", logtoSubject: "s" },
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    expect(settle).not.toHaveBeenCalled()
    foreignPlain.unmount()

    renderGate(
      deps({
        readState: jest.fn(async () => ({
          status: "offline" as const,
          sessionMetadata: {
            issuer: "https://old-deployment.example/oidc",
            clientId: "w",
            resource: "a",
            scopes: [],
          },
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
  })

  it("recovers from a local identity store read failure with an unavailable screen and retry", async () => {
    const readState = jest
      .fn<Promise<Awaited<ReturnType<NonNullable<CloudSignInGateDeps["readState"]>>>>, [string]>()
      .mockRejectedValueOnce(new Error("IndexedDB corrupted"))
      .mockResolvedValueOnce({
        status: "active",
        session,
        identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_1" },
      })
    renderGate(deps({ readState }))
    expect(await screen.findByTestId("cloud-sign-in-unavailable")).toHaveTextContent(
      "IndexedDB corrupted"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-retry"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("allows cancelling an in-flight web sign-in and surfaces remote logout warnings", async () => {
    let rejectLogin!: (error: Error) => void
    const signIn = jest.fn(
      () =>
        new Promise<LogtoSession>((_resolve, reject) => {
          rejectLogin = reject
        })
    )
    abandonPopup.mockClear()
    const first = renderGate(deps({ profile: "web-standalone", signIn: signIn as never }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-cancel"))
    expect(abandonPopup).toHaveBeenCalled()
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    // A late rejection of the abandoned attempt is not reported (G16).
    await act(async () => rejectLogin(new Error("popup closed")))
    expect(screen.queryByTestId("cloud-sign-in-error")).not.toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    first.unmount()

    renderGate(
      deps({
        signOut: jest.fn(async () =>
          signOutOutcome({
            binding: "done",
            botLinks: "done",
            hostLink: "not-applicable",
            remoteRevocation: "unsupported",
            browserSession: "not-applicable",
          })
        ),
        readState: async () => ({
          status: "active",
          session: {
            ...session,
            accessToken: `h.${Buffer.from(JSON.stringify({ sub: "sub_only" })).toString("base64url")}.s`,
          },
          identity: { userId: "usr_no_name", logtoSubject: "sub_only" },
        }),
        settle: async () => ({ outcome: "unaffiliated" as const }),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-person")).toHaveTextContent("sub_only")
    fireEvent.click(screen.getByTestId("cloud-sign-in-sign-out"))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("revocationUnsupported"))
  })
})

describe("CloudSignInGate with the official account", () => {
  const official = officialDeployment({})!
  const discoverOfficial = () =>
    jest.fn(async (): Promise<DeploymentDiscovery> => ({
      status: "official",
      deployment: official,
      reason: "single-user",
    }))
  const noLinks: PersonalSignIn["links"] = {
    identities: { connected: 0, conflicts: 0, unavailable: false },
    principals: { connected: 0, awaitingApproval: 0, conflicts: 0, unavailable: false },
    host: "not-applicable",
  }
  const personal = { session: {}, identity: {}, identityConflicts: [], links: noLinks } as never

  it.each([false, true])(
    "allows offline before provider discovery resolves (reauth=%s)",
    async (reauth) => {
      let complete!: (value: null) => void
      const readOfficialConfig = jest.fn(
        () =>
          new Promise<null>((resolve) => {
            complete = resolve
          })
      )
      if (reauth) recordOfficialPromptDecision("acct_a", "signed-in")
      renderGate(
        deps({
          discover: discoverOfficial(),
          readOfficialConfig,
          ...(reauth
            ? {
                readState: async () => ({
                  status: "reauth-required" as const,
                  reason: "expired" as const,
                  sessionMetadata: {
                    issuer: official.issuer,
                    clientId: "cognia-app",
                    resource: "r",
                    scopes: [],
                  },
                }),
              }
            : {}),
        })
      )
      await waitFor(() => expect(readOfficialConfig).toHaveBeenCalled())
      fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
      expect(await screen.findByTestId("app")).toBeInTheDocument()
      await act(async () => complete(null))
      expect(screen.getByTestId("app")).toBeInTheDocument()
      expect(readOfficialPromptDecision("acct_a")).toBe(reauth ? "signed-in" : "offline")
    }
  )

  it.each(["provider", "paste"])("remembers first-run offline during the %s step", async (step) => {
    const first = renderGate(
      deps({
        discover: discoverOfficial(),
        profile: "desktop",
        signInOfficial: async (_deployment, drivers) => {
          if (step === "paste")
            await drivers.waitForCode({ state: "st", redirectUri: "x" } as never)
          return new Promise<never>(() => {})
        },
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    if (step === "paste") await screen.findByTestId("cloud-sign-in-code-input")
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(readOfficialPromptDecision("acct_a")).toBe("offline")
    first.unmount()
    sessionStorage.clear()
    renderGate(deps({ discover: discoverOfficial() }))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("rechecks providers on a settings request without overwriting a previous sign-in decision", async () => {
    recordOfficialPromptDecision("acct_a", "signed-in")
    const readOfficialConfig = jest.fn(async () => null)
    renderGate(deps({ discover: discoverOfficial(), readOfficialConfig }))
    await screen.findByTestId("app")
    act(() => requestCloudSignIn("acct_a"))
    await screen.findByTestId("cloud-sign-in-official")
    expect(readOfficialConfig).toHaveBeenCalledWith(official, { forceRefresh: true })
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(readOfficialPromptDecision("acct_a")).toBe("signed-in")
  })

  it("offers the official account once, with its providers and no Logto or advanced form", async () => {
    renderGate(deps({ discover: discoverOfficial() }))
    expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
    for (const provider of ["feishu", "github", "google", "apple"]) {
      expect(screen.getByTestId(`cloud-sign-in-official-${provider}`)).toBeInTheDocument()
    }
    expect(screen.queryByTestId("cloud-sign-in-logto")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-advanced-toggle")).not.toBeInTheDocument()
    expect(screen.queryByTestId("app")).not.toBeInTheDocument()
  })

  it("remembers continuing offline for good, not just for the tab", async () => {
    const first = renderGate(deps({ discover: discoverOfficial() }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-offline"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(readOfficialPromptDecision("acct_a")).toBe("offline")
    first.unmount()

    sessionStorage.clear()
    renderGate(deps({ discover: discoverOfficial() }))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in")).not.toBeInTheDocument()
  })

  it("signs in on the official issuer with the provider pressed, then lets the app through", async () => {
    const signInOfficial = jest.fn(async () => personal)
    renderGate(deps({ discover: discoverOfficial(), signInOfficial, profile: "desktop" }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-feishu"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(signInOfficial).toHaveBeenCalledWith(
      official,
      expect.anything(),
      {
        redirectUri: "cn.cognia.app:/auth/callback",
        clientKind: "native",
        socialProvider: "feishu",
      },
      { localAccountId: "acct_a", assertCurrent: expect.any(Function) }
    )
    expect(readOfficialPromptDecision("acct_a")).toBe("signed-in")
  })

  it("uses the web client and its callback in a browser", async () => {
    const signInOfficial = jest.fn(async () => personal)
    renderGate(deps({ discover: discoverOfficial(), signInOfficial, profile: "web-standalone" }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    await screen.findByTestId("app")
    expect(signInOfficial).toHaveBeenCalledWith(
      official,
      expect.anything(),
      {
        redirectUri: `${window.location.origin}/logto/callback`,
        clientKind: "web",
        socialProvider: "github",
      },
      { localAccountId: "acct_a", assertCurrent: expect.any(Function) }
    )
  })

  it("keeps the screen and says why when the sign-in fails", async () => {
    const signInOfficial = jest.fn(async () => {
      throw new Error("issuer down")
    })
    abandonPopup.mockClear()
    renderGate(deps({ discover: discoverOfficial(), signInOfficial, profile: "web-standalone" }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-google"))
    expect(await screen.findByTestId("cloud-sign-in-error")).toHaveTextContent("issuer down")
    expect(screen.getByTestId("cloud-sign-in-official")).toBeInTheDocument()
    expect(readOfficialPromptDecision("acct_a")).toBeNull()
    // The popup reserved by the click is released, not left blank.
    expect(abandonPopup).toHaveBeenCalled()
  })

  const officialSession = { ...session, issuer: official.issuer }

  it("passes a personal session with no organization, and never settles it", async () => {
    const settle = jest.fn()
    renderGate(
      deps({
        discover: discoverOfficial(),
        settle,
        readState: jest.fn(async () => ({
          status: "active" as const,
          session: officialSession,
          identity: { userId: "usr_1", logtoSubject: "usr_1" },
        })),
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(settle).not.toHaveBeenCalled()
  })

  it("reads recovery notices without delaying an active login", async () => {
    const readRecoveryNotice = jest.fn(async () => ({
      kind: "passkeyUsed" as const,
      id: 2,
      at: "2026-12-13T01:00:00Z",
    }))
    renderGate(
      deps({
        discover: discoverOfficial(),
        readRecoveryNotice,
        readState: async () => ({
          status: "active" as const,
          session: officialSession,
          identity: { userId: "usr_1", logtoSubject: "usr_1" },
        }),
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(readRecoveryNotice).toHaveBeenCalledWith(officialSession, expect.anything())
    expect(localStorage.getItem("cognia.official-sign-in.decision.acct_a.notice")).toContain(
      "2026-12-13"
    )
  })
  it("passes an official session kept while the issuer is unreachable", async () => {
    renderGate(
      deps({
        discover: discoverOfficial(),
        readState: jest.fn(async () => ({
          status: "offline" as const,
          sessionMetadata: { ...officialSession, accessToken: undefined } as never,
        })) as never,
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("offers the official account over a session another issuer minted", async () => {
    renderGate(
      deps({
        discover: discoverOfficial(),
        readState: jest.fn(async () => ({
          status: "active" as const,
          session, // a self-hosted login whose deployment was forgotten
          identity: { userId: "usr_1", logtoSubject: "s" },
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
  })

  it("accepts a pasted callback on the desktop", async () => {
    let seenCode: { code: string; state: string } | undefined
    const signInOfficial = jest.fn(
      async (_deployment: unknown, drivers: { waitForCode: (r: never) => Promise<never> }) => {
        seenCode = await drivers.waitForCode({ state: "st", redirectUri: "x" } as never)
        return personal
      }
    )
    renderGate(
      deps({
        discover: discoverOfficial(),
        signInOfficial: signInOfficial as never,
        profile: "desktop",
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    fireEvent.change(await screen.findByTestId("cloud-sign-in-code-input"), {
      target: { value: "cn.cognia.app:/auth/callback?code=pasted-code&state=st" },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-code-submit"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(seenCode).toEqual({ code: "pasted-code", state: "st" })
  })

  it("returns to the official screen when the person cancels the paste", async () => {
    const signInOfficial = jest.fn(
      async (_deployment: unknown, drivers: { waitForCode: (r: never) => Promise<never> }) => {
        await drivers.waitForCode({ state: "st", redirectUri: "x" } as never)
        return personal
      }
    )
    renderGate(
      deps({
        discover: discoverOfficial(),
        signInOfficial: signInOfficial as never,
        profile: "desktop",
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    await screen.findByTestId("cloud-sign-in-code-input")
    fireEvent.click(screen.getByText("cancel"))
    expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-error")).not.toBeInTheDocument()
  })

  it("answers a Settings request for a self-hosted deployment with its own screen", async () => {
    renderGate(
      deps({
        readState: jest.fn(async () => ({
          status: "active" as const,
          session,
          identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_1" },
        })),
      })
    )
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    act(() => requestCloudSignIn("acct_a"))
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
  })

  it("discovers on demand when Settings asks a gate that was skipped (development)", async () => {
    const environment = jest.replaceProperty(process, "env", {
      ...process.env,
      NODE_ENV: "development",
      NEXT_PUBLIC_ACCOUNT_GATE: "0",
    })
    try {
      const discover = discoverOfficial()
      renderGate(deps({ discover }))
      expect(screen.getByTestId("app")).toBeInTheDocument()
      expect(discover).not.toHaveBeenCalled()
      act(() => requestCloudSignIn("acct_a"))
      expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
      expect(discover).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
      expect(await screen.findByTestId("app")).toBeInTheDocument()
    } finally {
      environment.restore()
    }
  })

  it("does not ask again after the screen was answered, even when signed out", async () => {
    recordOfficialPromptDecision("acct_a", "signed-in")
    renderGate(deps({ discover: discoverOfficial() }))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(localStorage.getItem(`${OFFICIAL_PROMPT_KEY_PREFIX}.acct_a`)).toBe("signed-in")
  })

  it("shows the screen again when Settings asks, for the profile it serves only", async () => {
    recordOfficialPromptDecision("acct_a", "offline")
    renderGate(deps({ discover: discoverOfficial() }))
    expect(await screen.findByTestId("app")).toBeInTheDocument()

    act(() => requestCloudSignIn("acct_other"))
    expect(screen.getByTestId("app")).toBeInTheDocument()

    act(() => requestCloudSignIn("acct_a"))
    expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
  })

  it("names the reason a previous session is not enough, even after the first-run prompt was answered", async () => {
    recordOfficialPromptDecision("acct_a", "signed-in")
    renderGate(
      deps({
        discover: discoverOfficial(),
        readState: jest.fn(async () => ({
          status: "reauth-required" as const,
          reason: "expired" as const,
          sessionMetadata: {
            issuer: official.issuer,
            clientId: "cognia-app",
            resource: "r",
            scopes: [],
          },
        })) as never,
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-reauth-expired")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(readOfficialPromptDecision("acct_a")).toBe("signed-in")
  })

  it("recovers with the regular personal PKCE flow", async () => {
    const signInOfficial = jest.fn(async () => personal)
    renderGate(
      deps({
        discover: discoverOfficial(),
        readOfficialConfig: async () => ({
          providers: [],
          coolingOffDays: 7,
          passkeyRecovery: true,
        }),
        signInOfficial,
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-recover"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(signInOfficial).toHaveBeenCalledWith(
      official,
      expect.anything(),
      expect.objectContaining({ socialProvider: "passkey" }),
      expect.anything()
    )
  })

  it("filters official provider buttons using live /api/account/config discovery", async () => {
    renderGate(
      deps({
        discover: discoverOfficial(),
        readOfficialConfig: jest.fn(async () => ({
          providers: ["feishu" as const, "github" as const],
          coolingOffDays: 7,
        })),
      })
    )
    expect(await screen.findByTestId("cloud-sign-in-official-feishu")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-official-github")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-official-google")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-official-apple")).not.toBeInTheDocument()
  })

  it("explains that a self-hosted deployment is needed when a pending invitation arrives in official/none mode and clears it on dismiss (F18/F41)", async () => {
    const { rememberPendingInvitation, readPendingInvitation } =
      await import("@/lib/identity/pending-invitation")
    rememberPendingInvitation("valid_invitation_token_1234567890")
    renderGate(deps({ discover: discoverOfficial() }))
    expect(await screen.findByTestId("cloud-sign-in-invitation-failed")).toHaveTextContent(
      "invitation.needsDeploymentTitle"
    )
    expect(screen.queryByTestId("cloud-sign-in-invitation-retry")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-invitation-continue"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(readPendingInvitation()).toBeNull()
  })

  it("does not silently skip a pending invitation when the tab previously chose Continue offline (F18)", async () => {
    const { rememberPendingInvitation, clearPendingInvitation } =
      await import("@/lib/identity/pending-invitation")
    sessionStorage.setItem(`${CLOUD_OFFLINE_KEY_PREFIX}.acct_a`, "1")
    rememberPendingInvitation("valid_invitation_token_offline_12345")
    try {
      renderGate(
        deps({
          discover: jest.fn(async () => deployment),
          readState: jest.fn(async () => ({ status: "signed-out" as const })) as never,
        })
      )
      expect(await screen.findByTestId("cloud-sign-in")).toHaveAttribute("data-view", "sign-in")
    } finally {
      clearPendingInvitation()
    }
  })
})

describe("CloudSignInGate account lifecycle", () => {
  const owner = { userId: "usr_owner", displayName: "Ada" } as never
  const official = officialDeployment({})!
  const discoverOfficial = () =>
    jest.fn(async (): Promise<DeploymentDiscovery> => ({
      status: "official",
      deployment: official,
      reason: "single-user",
    }))
  const links = (overrides: Partial<PersonalSignIn["links"]> = {}): PersonalSignIn["links"] => ({
    identities: { connected: 0, conflicts: 0, unavailable: false },
    principals: { connected: 0, awaitingApproval: 0, conflicts: 0, unavailable: false },
    host: "not-applicable",
    ...overrides,
  })

  it("reconciles the open profile once it is unlocked", async () => {
    const d = deps()
    renderGate(d)
    await waitFor(() => expect(d.reconcile).toHaveBeenCalledWith("acct_a"))
  })

  it("offers the owner's sign-in or another profile when the profile belongs to someone else (G2)", async () => {
    const d = deps({
      signIn: jest.fn(async () => {
        throw new UserBindingError("already-bound-to-another-user", "bound", owner)
      }),
    })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    const view = await screen.findByTestId("cloud-sign-in-bound-to-another")
    expect(view).toHaveTextContent("boundToAnother.title(Ada)")
    // Never the old advice to sign the owner out.
    expect(screen.queryByTestId("cloud-sign-in-error")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-sign-out")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("cloud-sign-in-bound-profiles"))
    expect(screen.getByTestId("account-manage-dialog")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("cloud-sign-in-bound-owner"))
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
  })

  it("returns to the official screen from the bound-to-another view", async () => {
    const signInOfficial = jest.fn(async () => {
      throw new UserBindingError("already-bound-to-another-user", "bound")
    })
    renderGate(deps({ discover: discoverOfficial(), signInOfficial, profile: "web-standalone" }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    expect(await screen.findByTestId("cloud-sign-in-bound-to-another")).toHaveTextContent(
      "boundToAnother.unknownOwner"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-bound-owner"))
    expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
    expect(readOfficialPromptDecision("acct_a")).toBeNull()
  })

  it("does not report a cancel that arrives as an aborted wait (G16)", async () => {
    const abort = new Error("aborted")
    abort.name = "AbortError"
    renderGate(
      deps({
        signIn: jest.fn(async () => {
          throw abort
        }),
      })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    expect(await screen.findByTestId("cloud-sign-in-social-github")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-error")).not.toBeInTheDocument()
  })

  it("names what a completed official sign-in left pending", async () => {
    const signInOfficial = jest.fn(
      async () =>
        ({
          session: {},
          identity: { projectionPending: true },
          identityConflicts: [],
          links: links({
            principals: { connected: 0, awaitingApproval: 2, conflicts: 1, unavailable: false },
            host: "unavailable",
          }),
        }) as never
    )
    renderGate(deps({ discover: discoverOfficial(), signInOfficial, profile: "web-standalone" }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(toast.info).toHaveBeenCalledWith("signInOutcome.profilePending")
    expect(toast.warning).toHaveBeenCalledWith("signInOutcome.links.principalConflict(1)", {
      description: "signInOutcome.links.principalAwaiting(2) signInOutcome.links.hostUnavailable",
    })
  })

  it("passes a sign-in that committed but did not finish, and asks again for one that left the profile signed out", async () => {
    const committed = jest.fn(async () => {
      throw new SignInIncompleteError("active")
    })
    const first = renderGate(
      deps({ discover: discoverOfficial(), signInOfficial: committed, profile: "web-standalone" })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(toast.warning).toHaveBeenCalledWith("signInOutcome.incompleteActive")
    expect(readOfficialPromptDecision("acct_a")).toBe("signed-in")
    first.unmount()

    localStorage.clear()
    const lost = jest.fn(async () => {
      throw new SignInIncompleteError("reauth-required")
    })
    renderGate(
      deps({ discover: discoverOfficial(), signInOfficial: lost, profile: "web-standalone" })
    )
    fireEvent.click(await screen.findByTestId("cloud-sign-in-official-github"))
    expect(await screen.findByTestId("cloud-sign-in-error")).toHaveTextContent(
      "signInOutcome.incomplete"
    )
    expect(screen.getByTestId("cloud-sign-in-official")).toBeInTheDocument()
  })

  it("re-reads the profile after a self-hosted sign-in that committed but did not finish", async () => {
    const readState = jest
      .fn<Promise<Awaited<ReturnType<NonNullable<CloudSignInGateDeps["readState"]>>>>, [string]>()
      .mockResolvedValueOnce({ status: "signed-out" })
      .mockResolvedValue({
        status: "active",
        session,
        identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_1" },
      })
    const d = deps({
      readState,
      signIn: jest.fn(async () => {
        throw new SignInIncompleteError("active")
      }),
    })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(toast.warning).toHaveBeenCalledWith("signInOutcome.incompleteActive")
    expect(d.discover).toHaveBeenCalledTimes(2)
  })

  it("keeps an invitation while the identity service is unreachable and continues it once when back online (G15)", async () => {
    rememberPendingInvitation("Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg")
    const offline = {
      status: "offline" as const,
      sessionMetadata: { issuer: session.issuer, clientId: "c", resource: "r", scopes: [] },
    }
    const readState = jest
      .fn<Promise<Awaited<ReturnType<NonNullable<CloudSignInGateDeps["readState"]>>>>, [string]>()
      .mockResolvedValueOnce(offline)
      .mockResolvedValue({
        status: "active",
        session,
        identity: { userId: "usr_1", logtoSubject: "s", orgId: "org_1" },
      })
    const d = deps({ readState })
    renderGate(d)
    const waiting = await screen.findByTestId("cloud-sign-in-invitation-failed")
    expect(waiting).toHaveTextContent("invitation.waitingTitle")
    expect(d.settle).not.toHaveBeenCalled()

    // Two signals arriving together continue the invitation once.
    act(() => {
      window.dispatchEvent(new Event("online"))
      window.dispatchEvent(new Event("online"))
    })
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    expect(d.settle).toHaveBeenCalledTimes(1)
    expect(d.discover).toHaveBeenCalledTimes(2)
  })

  it("lets the person drop a waiting invitation and go on offline", async () => {
    rememberPendingInvitation("Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg")
    const d = deps({
      readState: jest.fn(async () => ({
        status: "offline" as const,
        sessionMetadata: { issuer: session.issuer, clientId: "c", resource: "r", scopes: [] },
      })),
    })
    renderGate(d)
    const dismiss = await screen.findByTestId("cloud-sign-in-invitation-continue")
    expect(dismiss).toHaveTextContent("invitation.dismiss")
    fireEvent.click(dismiss)
    expect(await screen.findByTestId("app")).toBeInTheDocument()
    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    expect(d.discover).toHaveBeenCalledTimes(1)
  })

  it("re-reads the profile after a partial sign-out and names what is left", async () => {
    const d = deps({
      readState: jest.fn(async () => ({
        status: "active" as const,
        session,
        identity: { userId: "usr_a", logtoSubject: "s", displayName: "Ada" },
      })),
      settle: async () => ({ outcome: "unaffiliated" as const }),
      signOut: jest.fn(async () =>
        signOutOutcome(
          {
            binding: "pending",
            botLinks: "pending",
            hostLink: "pending",
            remoteRevocation: "done",
            browserSession: "not-applicable",
          },
          "partial"
        )
      ),
    })
    renderGate(d)
    fireEvent.click(await screen.findByTestId("cloud-sign-in-sign-out"))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("partial("), {
        description: "retriedLater",
      })
    )
    await waitFor(() => expect(d.discover).toHaveBeenCalledTimes(2))
  })

  it("switches between Official Cloud and a probed Self-Hosted server in-place without reloading", async () => {
    const official = officialDeployment({})!
    // Even if first-run Official was previously dismissed, an explicit switch
    // back to Official Cloud shows the official sign-in screen instead of passing.
    recordOfficialPromptDecision("acct_a", "offline")
    let useCustom = true
    const discover = jest.fn(async (): Promise<DeploymentDiscovery> =>
      useCustom ? deployment : { status: "official", deployment: official, reason: "no-host" }
    )
    const probeServer = jest.fn(async () => deployment)
    const clearHost = jest.fn(async () => true)
    const readOfficialConfig = jest.fn(async () => ({
      providers: ["feishu", "github"] as const,
      passkeyRecovery: false,
    }))

    renderGate(
      deps({
        profile: "desktop",
        discover,
        probeServer,
        clearHost,
        readOfficialConfig: readOfficialConfig as never,
      })
    )

    // Starts on Self-Hosted; open Server Picker and switch back to Official Cloud.
    expect(await screen.findByTestId("cloud-sign-in-methods")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-switch-server"))
    useCustom = false
    fireEvent.click(screen.getByTestId("cloud-sign-in-use-official"))
    expect(await screen.findByTestId("cloud-sign-in-official")).toBeInTheDocument()
    expect(clearHost).toHaveBeenCalledTimes(1)

    // Now switch back to Self-Hosted by probing the gateway in-place.
    fireEvent.click(screen.getByTestId("cloud-sign-in-switch-server"))
    fireEvent.change(screen.getByTestId("cloud-sign-in-server-url"), {
      target: { value: "https://host.example" },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-server-probe"))
    expect(await screen.findByTestId("cloud-sign-in-server-connect")).toBeInTheDocument()
    useCustom = true
    fireEvent.click(screen.getByTestId("cloud-sign-in-server-connect"))
    expect(await screen.findByTestId("cloud-sign-in-methods")).toBeInTheDocument()
  })

  it("captures the live authorization URL during desktop handoff so Reopen works and remembers last-used provider", async () => {
    const reopen = jest.fn(async () => true)
    const signIn = jest.fn(
      async (
        _deployment: unknown,
        _method: unknown,
        drivers: {
          openUrl: (url: string) => void
          waitForCode: (input: { state: string }) => Promise<unknown>
        }
      ) => {
        drivers.openUrl("https://logto.example/oidc/auth?state=st-live")
        await drivers.waitForCode({ state: "st-live" })
        return session
      }
    )
    renderGate(deps({ profile: "desktop", openUrl: reopen, signIn: signIn as never }))
    fireEvent.click(await screen.findByTestId("cloud-sign-in-social-github"))
    const reopenBtn = await screen.findByTestId("cloud-sign-in-reopen")
    fireEvent.click(reopenBtn)
    expect(reopen).toHaveBeenCalledWith("https://logto.example/oidc/auth?state=st-live")

    // Quiet cancel returns to sign-in with the subtle Last used tag on GitHub.
    fireEvent.click(screen.getByTestId("cloud-sign-in-cancel"))
    const githubBtn = await screen.findByTestId("cloud-sign-in-social-github")
    expect(githubBtn).toContainElement(screen.getByTestId("cloud-sign-in-last-used"))
    expect(screen.queryByTestId("cloud-sign-in-error")).not.toBeInTheDocument()
  })

  it("switches directly to an automatic-unlock local profile from the footer popover and opens the dialog for password profiles", async () => {
    const user = userEvent.setup()
    const switchAccount = jest.fn(async () => undefined)
    mockStore = {
      loaded: true,
      locked: false,
      unlockedAccountId: "acct_a",
      activeAccountId: "acct_a",
      accounts: [
        { id: "acct_a", displayName: "Work", protection: "device" },
        { id: "acct_auto", displayName: "Auto", protection: "device" },
        { id: "acct_pw", displayName: "Vaulted", protection: "password" },
      ],
      switchAccount,
    }
    renderGate(deps())
    const trigger = await screen.findByTestId("cloud-sign-in-profile-switcher")
    expect(trigger).toHaveTextContent("Work")

    await user.click(trigger)
    await user.click(screen.getByTestId("cloud-sign-in-profile-option-acct_auto"))
    expect(switchAccount).toHaveBeenCalledWith("acct_auto")

    await user.click(trigger)
    await user.click(screen.getByTestId("cloud-sign-in-profile-option-acct_pw"))
    expect(screen.getByTestId("account-manage-dialog")).toBeInTheDocument()
  })
})
