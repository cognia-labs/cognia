/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

const loadSnapshotMock = jest.fn()
jest.mock("@/lib/identity/org-switch", () => ({
  loadOrgSwitchSnapshot: (...args: unknown[]) => loadSnapshotMock(...args),
}))

const bindingGetMock = jest.fn()
jest.mock("@/lib/identity/user-binding", () => ({
  UserBindingRegistry: class {
    get(localAccountId: string) {
      return bindingGetMock(localAccountId)
    }
  },
}))

const getOrgMock = jest.fn()
jest.mock("@/lib/db/identity", () => ({
  getOrg: (orgId: string) => getOrgMock(orgId),
}))

const requestCloudSignInMock = jest.fn()
jest.mock("@/lib/identity/sign-in-request", () => ({
  requestCloudSignIn: (localAccountId: string) => requestCloudSignInMock(localAccountId),
}))

import { notifyAccountScopeChanged } from "@/lib/accounts/active-account-id"
import { saveDeploymentSource } from "@/lib/identity/deployment-source"

import { CloudAccountBlock } from "./cloud-account-block"

const OFFICIAL = {
  status: "official",
  deployment: {
    kind: "official",
    issuer: "https://id.cognia.example/oidc",
    audience: "https://api.cognia.example",
    nativeClientId: "native",
    webClientId: "web",
    issuerKind: "oidc",
    social: [],
  },
  reason: "no-host",
} as const

const SELF_HOSTED = {
  status: "ready",
  baseUrl: "https://cloud.acme.example",
  config: {
    oidc: { issuer: "https://auth.acme.example/oidc", audience: "acme", webClientId: "w" },
  },
  social: [],
  collaborationServiceUrl: "https://collab.acme.example",
  registrationPolicy: null,
  webOrigin: null,
} as const

const NO_HOST = { status: "none", reason: "no-host" } as const

function active(issuer: string, identity: Record<string, unknown> = {}) {
  return {
    status: "active",
    session: { issuer, resource: SELF_HOSTED.config.oidc.audience, accessToken: "token" },
    identity: { userId: "usr_1", logtoSubject: "sub", displayName: "Ada", ...identity },
  }
}

function snapshot(state: unknown, discovery: unknown, memberships: unknown = null) {
  return { state, discovery, memberships, membershipsError: null }
}

const openIdentity = jest.fn()

beforeEach(() => {
  localStorage.clear()
  loadSnapshotMock.mockReset()
  bindingGetMock.mockReset()
  bindingGetMock.mockResolvedValue(null)
  getOrgMock.mockReset()
  getOrgMock.mockResolvedValue(undefined)
  requestCloudSignInMock.mockReset()
  openIdentity.mockReset()
})

async function renderBlock(localAccountId: string | null = "acct_a") {
  const view = render(
    <CloudAccountBlock localAccountId={localAccountId} onOpenIdentity={openIdentity} />
  )
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

describe("CloudAccountBlock", () => {
  it("says it is checking while the cloud identity is read", async () => {
    loadSnapshotMock.mockReturnValue(new Promise(() => {}))
    await renderBlock()
    expect(screen.getByTestId("account-cloud-block")).toHaveAttribute("data-standing", "checking")
    expect(screen.getByRole("status")).toHaveTextContent("status.checking")
    expect(screen.queryByTestId("account-cloud-sign-in")).not.toBeInTheDocument()
    // The way to the object's own page is there from the start.
    expect(screen.getByTestId("account-cloud-manage")).toBeEnabled()
  })

  it("with no host and no official account, offers the deployment choice on the Identity tab", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, NO_HOST))
    const user = userEvent.setup()
    await renderBlock()
    await screen.findByText("status.signedOut")
    expect(screen.getByTestId("account-cloud-deployment")).toHaveTextContent("deployment.none")
    const signIn = screen.getByTestId("account-cloud-sign-in")
    expect(signIn).toHaveTextContent("chooseDeployment")
    await user.click(signIn)
    expect(openIdentity).toHaveBeenCalledTimes(1)
    expect(requestCloudSignInMock).not.toHaveBeenCalled()
  })

  it("asks the gate for the official sign-in screen for the served profile", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    const user = userEvent.setup()
    await renderBlock("acct_a")
    await user.click(await screen.findByTestId("account-cloud-sign-in"))
    expect(requestCloudSignInMock).toHaveBeenCalledWith("acct_a")
    expect(openIdentity).not.toHaveBeenCalled()
    expect(screen.getByTestId("account-cloud-deployment")).toHaveTextContent("deployment.official")
  })

  it("asks the gate directly for a self-hosted sign-in and names the host", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, SELF_HOSTED))
    const user = userEvent.setup()
    await renderBlock()
    expect(await screen.findByTestId("account-cloud-deployment")).toHaveTextContent(
      'deployment.selfHosted:{"host":"cloud.acme.example"}'
    )
    await user.click(screen.getByTestId("account-cloud-sign-in"))
    expect(requestCloudSignInMock).toHaveBeenCalledWith("acct_a")
    expect(openIdentity).not.toHaveBeenCalled()
  })

  it("shows an official account as signed in with no organization to choose", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(active(OFFICIAL.deployment.issuer, { email: "ada@x.dev" }), OFFICIAL)
    )
    await renderBlock()
    expect(await screen.findByText("status.signedIn")).toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("Ada")
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("ada@x.dev")
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("personHint")
    expect(screen.getByTestId("account-cloud-organization")).toHaveTextContent(
      "organizationPersonal"
    )
    expect(screen.queryByTestId("account-cloud-sign-in")).not.toBeInTheDocument()
  })

  it("names the organization a self-hosted session works in", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(active(SELF_HOSTED.config.oidc.issuer, { orgId: "org_7" }), SELF_HOSTED, [
        { orgId: "org_7", orgName: "Acme Research" },
      ])
    )
    await renderBlock()
    expect(await screen.findByTestId("account-cloud-organization")).toHaveTextContent(
      "Acme Research"
    )
  })

  it("keeps 'no organization chosen' a signed-in state, apart from signed out", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(active(SELF_HOSTED.config.oidc.issuer), SELF_HOSTED)
    )
    await renderBlock()
    expect(await screen.findByText("status.signedIn")).toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-organization")).toHaveTextContent("organizationNone")
    expect(screen.queryByText("status.signedOut")).not.toBeInTheDocument()
    expect(screen.queryByTestId("account-cloud-sign-in")).not.toBeInTheDocument()
  })

  it("does not present another deployment's session as signed in here", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(active("https://auth.old.example/oidc", { orgId: "org_old" }), SELF_HOSTED)
    )
    await renderBlock()
    expect(await screen.findByText("status.otherDeployment")).toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-block")).toHaveAttribute(
      "data-standing",
      "other-deployment"
    )
    expect(screen.queryByTestId("account-cloud-person")).not.toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-sign-in")).toHaveTextContent("signIn")
  })

  it("offline: shows the last known person and organization, and pauses cloud actions", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(
        {
          status: "offline",
          sessionMetadata: {
            issuer: `${SELF_HOSTED.config.oidc.issuer}/`,
            clientId: "c",
            resource: "r",
            scopes: [],
          },
        },
        SELF_HOSTED
      )
    )
    bindingGetMock.mockResolvedValue({
      localAccountId: "acct_a",
      userId: "usr_1",
      orgId: "org_7",
      logtoSubject: "sub",
      logtoIssuer: SELF_HOSTED.config.oidc.issuer,
      displayName: "Ada",
      email: "ada@x.dev",
      boundAt: 1,
      updatedAt: 1,
    })
    getOrgMock.mockResolvedValue({ id: "org_7", displayName: "Acme Research" })
    await renderBlock()
    expect(await screen.findByText("status.offline")).toBeInTheDocument()
    expect(bindingGetMock).toHaveBeenCalledWith("acct_a")
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("Ada")
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("lastKnown")
    expect(screen.getByTestId("account-cloud-organization")).toHaveTextContent("Acme Research")
    expect(screen.queryByTestId("account-cloud-sign-in")).not.toBeInTheDocument()
  })

  it("offline: does not borrow a binding that names another issuer", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(
        {
          status: "offline",
          sessionMetadata: {
            issuer: OFFICIAL.deployment.issuer,
            clientId: "c",
            resource: "r",
            scopes: [],
          },
        },
        OFFICIAL
      )
    )
    bindingGetMock.mockResolvedValue({
      localAccountId: "acct_a",
      userId: "usr_9",
      logtoSubject: "sub",
      logtoIssuer: "https://auth.other.example/oidc",
      displayName: "Mallory",
      boundAt: 1,
      updatedAt: 1,
    })
    await renderBlock()
    expect(await screen.findByText("status.offline")).toBeInTheDocument()
    expect(screen.queryByText("Mallory")).not.toBeInTheDocument()
  })

  it("reauth: offers to sign in again through the gate on the official account", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(
        {
          status: "reauth-required",
          reason: "expired",
          sessionMetadata: {
            issuer: OFFICIAL.deployment.issuer,
            clientId: "c",
            resource: "r",
            scopes: [],
          },
        },
        OFFICIAL
      )
    )
    const user = userEvent.setup()
    await renderBlock()
    expect(await screen.findByText("status.reauth")).toBeInTheDocument()
    const again = screen.getByTestId("account-cloud-sign-in")
    expect(again).toHaveTextContent("signInAgain")
    await user.click(again)
    expect(requestCloudSignInMock).toHaveBeenCalledWith("acct_a")
  })

  it("re-reads when the profile's deployment changes from official to self-hosted", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    await renderBlock()
    expect(await screen.findByTestId("account-cloud-deployment")).toHaveTextContent(
      "deployment.official"
    )
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, SELF_HOSTED))
    act(() => {
      saveDeploymentSource("acct_a", { baseUrl: SELF_HOSTED.baseUrl })
    })
    await waitFor(() =>
      expect(screen.getByTestId("account-cloud-deployment")).toHaveTextContent(
        'deployment.selfHosted:{"host":"cloud.acme.example"}'
      )
    )
    expect(loadSnapshotMock).toHaveBeenCalledTimes(2)
  })

  it("re-reads when a sign-in or sign-out publishes a scope change", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    await renderBlock()
    await screen.findByText("status.signedOut")
    loadSnapshotMock.mockResolvedValue(snapshot(active(OFFICIAL.deployment.issuer), OFFICIAL))
    act(() => notifyAccountScopeChanged())
    expect(await screen.findByText("status.signedIn")).toBeInTheDocument()
  })

  it("re-reads when the connection returns", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    await renderBlock()
    await screen.findByText("status.signedOut")
    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    await waitFor(() => expect(loadSnapshotMock).toHaveBeenCalledTimes(2))
  })

  it("never shows the previous profile's person or organization after a switch", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(active(SELF_HOSTED.config.oidc.issuer, { orgId: "org_7" }), SELF_HOSTED, [
        { orgId: "org_7", orgName: "Acme Research" },
      ])
    )
    const view = await renderBlock("acct_a")
    expect(await screen.findByText("Acme Research")).toBeInTheDocument()

    let resolveB: (value: unknown) => void = () => {}
    loadSnapshotMock.mockReturnValue(new Promise((resolve) => (resolveB = resolve)))
    view.rerender(<CloudAccountBlock localAccountId="acct_b" onOpenIdentity={openIdentity} />)
    // Between the switch and B's answer: checking, never A's identity.
    expect(screen.queryByText("Ada")).not.toBeInTheDocument()
    expect(screen.queryByText("Acme Research")).not.toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-block")).toHaveAttribute("data-standing", "checking")

    await act(async () => {
      resolveB(snapshot({ status: "signed-out" }, SELF_HOSTED))
    })
    expect(await screen.findByText("status.signedOut")).toBeInTheDocument()
    expect(loadSnapshotMock).toHaveBeenLastCalledWith("acct_b")
  })

  it("drops a late answer for a profile that is no longer served", async () => {
    let resolveA: (value: unknown) => void = () => {}
    loadSnapshotMock.mockReturnValueOnce(new Promise((resolve) => (resolveA = resolve)))
    const view = await renderBlock("acct_a")
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    view.rerender(<CloudAccountBlock localAccountId="acct_b" onOpenIdentity={openIdentity} />)
    expect(await screen.findByText("status.signedOut")).toBeInTheDocument()

    await act(async () => {
      resolveA(snapshot(active(OFFICIAL.deployment.issuer), OFFICIAL))
    })
    expect(screen.queryByText("Ada")).not.toBeInTheDocument()
    expect(screen.getByText("status.signedOut")).toBeInTheDocument()
  })

  it("says so when the profile's binding cannot be read, and retries", async () => {
    loadSnapshotMock.mockRejectedValueOnce(new Error("registry locked"))
    const user = userEvent.setup()
    await renderBlock()
    expect(await screen.findByRole("alert")).toHaveTextContent("loadFailed")
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    await user.click(screen.getByTestId("account-cloud-retry"))
    expect(await screen.findByText("status.signedOut")).toBeInTheDocument()
  })

  it("opens the object's own management page from Manage", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot(active(OFFICIAL.deployment.issuer), OFFICIAL))
    const user = userEvent.setup()
    await renderBlock()
    await screen.findByText("status.signedIn")
    await user.click(screen.getByTestId("account-cloud-manage"))
    expect(openIdentity).toHaveBeenCalledTimes(1)
  })
})
