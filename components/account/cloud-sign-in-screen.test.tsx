/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join(",")})` : key
    t.has = () => true
    return t
  },
}))

const openExternalMock = jest.fn(async (_url: string) => undefined)
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (url: string) => openExternalMock(url),
}))

import { PRIVACY_URL, TERMS_URL } from "@/lib/constants/external-urls"
import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"

import { CloudSignInScreen, type CloudSignInScreenProps } from "./cloud-sign-in-screen"

const deployment: ReadyDeployment = {
  status: "ready",
  baseUrl: "https://host.example",
  config: {
    deploymentMode: "multi-tenant",
    hostId: "h",
    oidc: { issuer: "https://logto.example/oidc", webClientId: "w", audience: "a", scopes: [] },
  } as unknown as ReadyDeployment["config"],
  social: [
    { provider: "github", directSignIn: "social:github" },
    { provider: "acme-sso", directSignIn: "sso:acme" },
  ],
  collaborationServiceUrl: "https://collab.example",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: null,
}

function handlers(): Omit<CloudSignInScreenProps, "view" | "error" | "busy"> {
  return {
    onSocial: jest.fn(),
    onOfficialProvider: jest.fn(),
    onLogto: jest.fn(),
    onManual: jest.fn(),
    onSubmitCode: jest.fn(),
    onCancelCode: jest.fn(),
    onContinueOffline: jest.fn(),
    onChoose: jest.fn(),
    onRedeem: jest.fn(),
    onClaim: jest.fn(),
    onSignOut: jest.fn(),
  }
}

describe("CloudSignInScreen", () => {
  it("offers enrolled recovery even without any social providers", () => {
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{
          kind: "official",
          deployment: officialDeployment({})!,
          enabledProviders: [],
          passkeyRecovery: true,
        }}
        error={null}
        busy={false}
        {...h}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "official.recover" }))
    expect(h.onOfficialProvider).toHaveBeenCalledWith("passkey")
    expect(screen.queryByText("official.noProviders")).not.toBeInTheDocument()
  })

  it("presents the official account with its four providers and a lasting offline choice", () => {
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{ kind: "official", deployment: officialDeployment({})! }}
        error={null}
        busy={false}
        {...h}
      />
    )
    expect(screen.getByRole("heading")).toHaveTextContent("official.title")
    expect(screen.getByText("official.description")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-official-apple")).toHaveTextContent(
      "continueWith(provider.apple)"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-official-feishu"))
    expect(h.onOfficialProvider).toHaveBeenCalledWith("feishu")
    // The offline hint says the screen will not come back.
    expect(screen.getByText("official.offlineHint")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalled()
    expect(screen.queryByTestId("cloud-sign-in-logto")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-manual")).not.toBeInTheDocument()
  })

  it("marks each provider button with the provider's own logo", () => {
    render(
      <CloudSignInScreen
        view={{ kind: "official", deployment: officialDeployment({})! }}
        error={null}
        busy={false}
        {...handlers()}
      />
    )
    const mark = (provider: string) =>
      screen.getByTestId(`cloud-sign-in-official-${provider}`).querySelector("img")
    expect(mark("feishu")).toHaveAttribute("src", "/icons/brands/feishu-color.svg")
    expect(mark("github")).toHaveAttribute("src", "/icons/lobe/github.svg")
    expect(mark("google")).toHaveAttribute("src", "/icons/lobe/google-color.svg")
    expect(mark("apple")).toHaveAttribute("src", "/icons/lobe/apple.svg")
    // Decorative: the button's own text names the provider.
    expect(mark("github")).toHaveAttribute("alt", "")
  })

  it("disables the official providers while busy and names an expired session", () => {
    render(
      <CloudSignInScreen
        view={{ kind: "official", deployment: officialDeployment({})!, reauth: "expired" }}
        error={null}
        busy
        {...handlers()}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-official-github")).toBeDisabled()
    expect(screen.getByTestId("cloud-sign-in-reauth-expired")).toHaveTextContent("reauth.expired")
  })

  it("offers every social method by name, the plain Logto page, offline, and a manual form", () => {
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{ kind: "sign-in", deployment, canContinueOffline: true }}
        error={null}
        busy={false}
        {...h}
      />
    )
    expect(screen.getByRole("heading")).toHaveTextContent("title(logto.example)")
    // A known provider gets its translated name, an unknown one its own.
    expect(screen.getByTestId("cloud-sign-in-social-github")).toHaveTextContent(
      "continueWith(provider.github)"
    )
    expect(screen.getByTestId("cloud-sign-in-social-acme-sso")).toHaveTextContent(
      "continueWith(acme-sso)"
    )
    // A vendored mark for a known provider, the generic arrow for an unknown one.
    expect(screen.getByTestId("cloud-sign-in-social-github").querySelector("img")).toHaveAttribute(
      "src",
      "/icons/lobe/github.svg"
    )
    expect(screen.getByTestId("cloud-sign-in-social-acme-sso").querySelector("img")).toBeNull()
    expect(screen.getByTestId("cloud-sign-in-social-acme-sso").querySelector("svg")).not.toBeNull()
    fireEvent.click(screen.getByTestId("cloud-sign-in-social-github"))
    expect(h.onSocial).toHaveBeenCalledWith({ provider: "github", directSignIn: "social:github" })
    fireEvent.click(screen.getByTestId("cloud-sign-in-logto"))
    expect(h.onLogto).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("cloud-sign-in-advanced-toggle"))
    fireEvent.click(screen.getByTestId("cloud-sign-in-manual-submit"))
    expect(h.onManual).not.toHaveBeenCalled()
    for (const [key, value] of Object.entries({
      issuer: " https://x/oidc ",
      clientId: "c",
      resource: "r",
      redirectUri: "u",
    })) {
      fireEvent.input(screen.getByTestId(`cloud-sign-in-manual-${key}`), { target: { value } })
    }
    fireEvent.click(screen.getByTestId("cloud-sign-in-manual-submit"))
    expect(h.onManual).toHaveBeenCalledWith({
      issuer: "https://x/oidc",
      clientId: "c",
      resource: "r",
      redirectUri: "u",
    })
  })

  it("says why a lapsed session needs signing in again", () => {
    render(
      <CloudSignInScreen
        view={{ kind: "sign-in", deployment, reauth: "revoked", canContinueOffline: false }}
        error={null}
        busy={false}
        {...handlers()}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-reauth-revoked")).toHaveTextContent("reauth.revoked")
    expect(screen.queryByTestId("cloud-sign-in-offline")).not.toBeInTheDocument()
  })

  it("takes the pasted callback and can cancel", () => {
    const h = handlers()
    render(<CloudSignInScreen view={{ kind: "awaiting-code" }} error={null} busy={false} {...h} />)
    expect(screen.getByTestId("cloud-sign-in-code-submit")).toBeDisabled()
    fireEvent.change(screen.getByTestId("cloud-sign-in-code-input"), {
      target: { value: "https://cb?code=abc&state=s" },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-code-submit"))
    expect(h.onSubmitCode).toHaveBeenCalledWith("https://cb?code=abc&state=s")
    fireEvent.click(screen.getByRole("button", { name: "cancel" }))
    expect(h.onCancelCode).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalled()
  })

  it("lists organizations with role and workspace count and reports the choice", () => {
    const h = handlers()
    const memberships = [
      {
        orgId: "org_a",
        orgName: "Acme",
        userId: "usr_1",
        orgRole: "owner" as const,
        workspaceCount: 3,
      },
      { orgId: "org_b", orgName: "Beta", userId: "usr_2", workspaceCount: 1 },
    ]
    render(
      <CloudSignInScreen
        view={{ kind: "choose", memberships }}
        error={null}
        busy={false}
        personName="Ada"
        {...h}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-org-org_a")).toHaveTextContent("role.owner")
    expect(screen.getByTestId("cloud-sign-in-org-org_b")).toHaveTextContent("role.guest")
    expect(screen.getByTestId("cloud-sign-in-org-org_b")).toHaveTextContent("workspaces(1)")
    fireEvent.click(screen.getByTestId("cloud-sign-in-choose-org_b"))
    expect(h.onChoose).toHaveBeenCalledWith(memberships[1])
    expect(screen.getByTestId("cloud-sign-in-person")).toHaveTextContent("signedInAs(Ada)")
    fireEvent.click(screen.getByTestId("cloud-sign-in-sign-out"))
    expect(h.onSignOut).toHaveBeenCalled()
  })

  it("validates the invitation token and the claim before calling out", () => {
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{ kind: "unaffiliated", deployment, allowClaim: true }}
        error={null}
        busy={false}
        {...h}
      />
    )
    fireEvent.change(screen.getByTestId("cloud-sign-in-token"), { target: { value: "nope" } })
    fireEvent.click(screen.getByTestId("cloud-sign-in-redeem-submit"))
    expect(h.onRedeem).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("invitation.invalid")
    const token = "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg"
    fireEvent.change(screen.getByTestId("cloud-sign-in-token"), { target: { value: ` ${token} ` } })
    fireEvent.click(screen.getByTestId("cloud-sign-in-redeem-submit"))
    expect(h.onRedeem).toHaveBeenCalledWith(token)

    fireEvent.click(screen.getByTestId("cloud-sign-in-tab-claim"))
    fireEvent.click(screen.getByTestId("cloud-sign-in-claim-submit"))
    expect(h.onClaim).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId("cloud-sign-in-credential"), { target: { value: "cred" } })
    fireEvent.change(screen.getByTestId("cloud-sign-in-org-name"), { target: { value: " Acme " } })
    fireEvent.click(screen.getByTestId("cloud-sign-in-claim-submit"))
    expect(h.onClaim).toHaveBeenCalledWith({ credential: "cred", orgName: "Acme" })
  })

  it("hides the claim when the deployment does not allow it, and shows errors", () => {
    render(
      <CloudSignInScreen
        view={{ kind: "unaffiliated", deployment, allowClaim: false }}
        error="boom"
        busy={false}
        {...handlers()}
      />
    )
    expect(screen.queryByTestId("cloud-sign-in-claim")).not.toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-error")).toHaveTextContent("boom")
  })

  it("names the host it could not reach and lets the person carry on offline", () => {
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{
          kind: "unavailable",
          baseUrl: "https://h",
          message: "down",
          canContinueOffline: true,
        }}
        error={null}
        busy={false}
        {...h}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-unavailable")).toHaveTextContent(
      "unavailable.body(https://h,down)"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalled()
  })

  it("shows discovery failure without inventing a host address", () => {
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{
          kind: "unavailable",
          baseUrl: null,
          message: "IPC unavailable",
          canContinueOffline: true,
        }}
        error={null}
        busy={false}
        {...h}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-unavailable")).toHaveTextContent(
      "unavailable.discoveryFailed(IPC unavailable)"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalled()
  })

  it("offers cancel and offline while signing in, retry when unavailable, and sign-out even without a profile name", () => {
    const onCancelSignIn = jest.fn()
    const onRetry = jest.fn()
    const h = { ...handlers(), onCancelSignIn, onRetry }
    const { rerender } = render(
      <CloudSignInScreen
        view={{ kind: "signing-in", canContinueOffline: true }}
        error={null}
        busy
        {...h}
      />
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-cancel"))
    expect(onCancelSignIn).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalledTimes(1)

    rerender(
      <CloudSignInScreen
        view={{ kind: "unavailable", baseUrl: null, message: "db error", canContinueOffline: true }}
        error={null}
        busy={false}
        {...h}
      />
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-retry"))
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(
      <CloudSignInScreen
        view={{ kind: "unaffiliated", deployment, allowClaim: false }}
        error={null}
        busy={false}
        personName={null}
        {...h}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-person")).toHaveTextContent("signedInNoName")
    fireEvent.click(screen.getByTestId("cloud-sign-in-sign-out"))
    expect(h.onSignOut).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalledTimes(2)
  })

  it("renders clickable Terms & Privacy links and filters official providers by enabledProviders", () => {
    openExternalMock.mockClear()
    const { rerender } = render(
      <CloudSignInScreen
        view={{
          kind: "official",
          deployment: officialDeployment({})!,
          enabledProviders: ["feishu", "github"],
        }}
        error={null}
        busy={false}
        {...handlers()}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-official-feishu")).toBeInTheDocument()
    expect(screen.getByTestId("cloud-sign-in-official-github")).toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-official-google")).not.toBeInTheDocument()
    expect(screen.queryByTestId("cloud-sign-in-official-apple")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("cloud-sign-in-terms"))
    expect(openExternalMock).toHaveBeenCalledWith(TERMS_URL)
    fireEvent.click(screen.getByTestId("cloud-sign-in-privacy"))
    expect(openExternalMock).toHaveBeenCalledWith(PRIVACY_URL)

    rerender(
      <CloudSignInScreen
        view={{
          kind: "official",
          deployment: officialDeployment({})!,
          enabledProviders: [],
        }}
        error={null}
        busy={false}
        {...handlers()}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-official-empty")).toHaveTextContent(
      "official.noProviders"
    )
  })

  /** F18: a person already in an org whose invitation failed keeps their org. */
  it("offers a retry and the current organization when a kept invitation failed", () => {
    const onRetryInvitation = jest.fn()
    const onContinueCurrent = jest.fn()
    render(
      <CloudSignInScreen
        view={{ kind: "invitation-failed" }}
        error="invitation unavailable"
        busy={false}
        personName="Ada"
        {...handlers()}
        onRetryInvitation={onRetryInvitation}
        onContinueCurrent={onContinueCurrent}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-invitation-failed")).toHaveTextContent(
      "invitation.failedTitle"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-invitation-retry"))
    expect(onRetryInvitation).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("cloud-sign-in-invitation-continue"))
    expect(onContinueCurrent).toHaveBeenCalled()
    // Offline is not the way out: they are signed in with an org to go to.
    expect(screen.queryByTestId("cloud-sign-in-offline")).not.toBeInTheDocument()
  })

  it("offers the owner's sign-in or another profile when the profile belongs to someone else", () => {
    const onSignInAsOwner = jest.fn()
    const onManageProfiles = jest.fn()
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{ kind: "bound-to-another", ownerName: "Ada" }}
        error={null}
        busy={false}
        {...h}
        onSignInAsOwner={onSignInAsOwner}
        onManageProfiles={onManageProfiles}
      />
    )
    const view = screen.getByTestId("cloud-sign-in-bound-to-another")
    expect(view).toHaveTextContent("boundToAnother.title(Ada)")
    fireEvent.click(screen.getByTestId("cloud-sign-in-bound-owner"))
    expect(onSignInAsOwner).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("cloud-sign-in-bound-profiles"))
    expect(onManageProfiles).toHaveBeenCalled()
    // Signing the owner out is never offered as the way forward.
    expect(screen.queryByTestId("cloud-sign-in-sign-out")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-offline"))
    expect(h.onContinueOffline).toHaveBeenCalled()
  })

  it("names an unknown owner generically", () => {
    render(
      <CloudSignInScreen
        view={{ kind: "bound-to-another", ownerName: null }}
        error={null}
        busy
        {...handlers()}
        onSignInAsOwner={jest.fn()}
      />
    )
    expect(screen.getByTestId("cloud-sign-in-bound-owner")).toHaveTextContent(
      "boundToAnother.signInAsOwner(boundToAnother.unknownOwner)"
    )
    expect(screen.getByTestId("cloud-sign-in-bound-owner")).toBeDisabled()
    expect(screen.queryByTestId("cloud-sign-in-bound-profiles")).not.toBeInTheDocument()
  })

  it("says an invitation waits for the connection, and offers to drop it rather than to continue an organization", () => {
    const onRetryInvitation = jest.fn()
    const onContinueCurrent = jest.fn()
    render(
      <CloudSignInScreen
        view={{ kind: "invitation-failed", waitingForNetwork: true }}
        error={null}
        busy={false}
        {...handlers()}
        onRetryInvitation={onRetryInvitation}
        onContinueCurrent={onContinueCurrent}
      />
    )
    const view = screen.getByTestId("cloud-sign-in-invitation-failed")
    expect(view).toHaveTextContent("invitation.waitingTitle")
    expect(view).toHaveTextContent("invitation.waitingBody")
    fireEvent.click(screen.getByTestId("cloud-sign-in-invitation-retry"))
    expect(onRetryInvitation).toHaveBeenCalled()
    const dismiss = screen.getByTestId("cloud-sign-in-invitation-continue")
    expect(dismiss).toHaveTextContent("invitation.dismiss")
    fireEvent.click(dismiss)
    expect(onContinueCurrent).toHaveBeenCalled()
  })

  it("keeps horizontal padding on the inner section so safe-area-px cannot collapse it to zero", () => {
    render(
      <CloudSignInScreen view={{ kind: "checking" }} error={null} busy={false} {...handlers()} />
    )
    const main = screen.getByTestId("cloud-sign-in")
    expect(main).toHaveClass("safe-area-px", "safe-area-py")
    expect(main).not.toHaveClass("px-4")
    expect(main).toHaveAttribute("data-bg-target", "global")
    expect(main.querySelector("section")).toHaveClass("px-4", "py-6")
  })

  it("supports in-place server switching with live probe, TLS fingerprint disclosure, and switching back to official", async () => {
    const onProbeServer = jest.fn(async () => deployment)
    const onSelectServer = jest.fn()
    const onUseOfficialServer = jest.fn()
    const { rerender } = render(
      <CloudSignInScreen
        view={{ kind: "official", deployment: officialDeployment({})! }}
        error={null}
        busy={false}
        officialAvailable
        onProbeServer={onProbeServer}
        onSelectServer={onSelectServer}
        onUseOfficialServer={onUseOfficialServer}
        {...handlers()}
      />
    )

    // Open in-place Server Picker from the persistent Server Context Bar.
    fireEvent.click(screen.getByTestId("cloud-sign-in-switch-server"))
    expect(screen.getByTestId("cloud-sign-in-server-picker")).toBeInTheDocument()

    // Invalid URL reports inline error without calling probe.
    fireEvent.change(screen.getByTestId("cloud-sign-in-server-url"), {
      target: { value: "ftp://bad" },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-server-probe"))
    expect(screen.getByTestId("cloud-sign-in-probe-error")).toHaveTextContent(
      "deployment.error.invalid"
    )
    expect(onProbeServer).not.toHaveBeenCalled()

    // Expand optional TLS fingerprint and probe a valid self-hosted gateway.
    fireEvent.click(screen.getByTestId("cloud-sign-in-server-tls-toggle"))
    fireEvent.change(screen.getByTestId("cloud-sign-in-server-url"), {
      target: { value: "https://host.example" },
    })
    fireEvent.change(screen.getByTestId("cloud-sign-in-server-fingerprint"), {
      target: { value: "a".repeat(64) },
    })
    fireEvent.click(screen.getByTestId("cloud-sign-in-server-probe"))
    await waitFor(() =>
      expect(onProbeServer).toHaveBeenCalledWith({
        baseUrl: "https://host.example",
        fingerprint: "a".repeat(64),
      })
    )
    expect(screen.getByTestId("cloud-sign-in-server-probe-result")).toHaveTextContent(
      "deployment.result.status.ready"
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-server-connect"))
    expect(onSelectServer).toHaveBeenCalledWith({
      baseUrl: "https://host.example",
      fingerprint: "a".repeat(64),
    })

    // From a self-hosted sign-in view, switching back to Official Cloud works in-place.
    rerender(
      <CloudSignInScreen
        view={{ kind: "sign-in", deployment, canContinueOffline: true }}
        error={null}
        busy={false}
        officialAvailable
        onProbeServer={onProbeServer}
        onSelectServer={onSelectServer}
        onUseOfficialServer={onUseOfficialServer}
        {...handlers()}
      />
    )
    fireEvent.click(screen.getByTestId("cloud-sign-in-switch-server"))
    fireEvent.click(screen.getByTestId("cloud-sign-in-use-official"))
    expect(onUseOfficialServer).toHaveBeenCalledTimes(1)
  })

  it("renders contextual handoff actions and a progressive collapsible paste drawer with live validation", () => {
    const onReopenBrowser = jest.fn()
    const h = handlers()
    render(
      <CloudSignInScreen
        view={{ kind: "awaiting-code" }}
        error={null}
        busy={false}
        transport="desktop"
        activeProvider="github"
        activeAuthUrl="https://id.cognia.cn/authorize?state=st"
        onReopenBrowser={onReopenBrowser}
        {...h}
      />
    )

    expect(screen.getByTestId("cloud-sign-in-handoff")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("cloud-sign-in-reopen"))
    expect(onReopenBrowser).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("cloud-sign-in-copy-link")).toBeInTheDocument()

    // Progressive paste drawer starts collapsed and opens on toggle.
    const form = screen.getByTestId("cloud-sign-in-code")
    expect(form).toHaveAttribute("hidden")
    fireEvent.click(screen.getByTestId("cloud-sign-in-paste-toggle"))
    expect(form).not.toHaveAttribute("hidden")

    // Live URL / code / invalid feedback powered by extractCallback.
    fireEvent.change(screen.getByTestId("cloud-sign-in-code-input"), {
      target: { value: "not a valid callback with spaces" },
    })
    expect(screen.getByTestId("cloud-sign-in-code-status")).toHaveTextContent(
      "handoff.pasteInvalid"
    )

    fireEvent.change(screen.getByTestId("cloud-sign-in-code-input"), {
      target: { value: "barecode123" },
    })
    expect(screen.getByTestId("cloud-sign-in-code-status")).toHaveTextContent(
      "handoff.pasteDetectedCode"
    )

    fireEvent.change(screen.getByTestId("cloud-sign-in-code-input"), {
      target: { value: "cn.cognia.app:/auth/callback?code=abc&state=st" },
    })
    expect(screen.getByTestId("cloud-sign-in-code-status")).toHaveTextContent(
      "handoff.pasteDetectedUrl"
    )
  })

  it("shows subtle last-used tag, pending invitation banner, and footer local profile switcher popover", async () => {
    const user = userEvent.setup()
    const onSelectLocalProfile = jest.fn()
    const onManageProfiles = jest.fn()
    render(
      <CloudSignInScreen
        view={{ kind: "official", deployment: officialDeployment({})! }}
        error={null}
        busy={false}
        lastUsedProvider="feishu"
        hasPendingInvitation
        activeLocalProfile={{ id: "acct_a", displayName: "Work Profile" }}
        localProfiles={[
          { id: "acct_a", displayName: "Work Profile", unlocksWithoutPrompt: true },
          { id: "acct_b", displayName: "Personal", unlocksWithoutPrompt: false },
        ]}
        onSelectLocalProfile={onSelectLocalProfile}
        onManageProfiles={onManageProfiles}
        {...handlers()}
      />
    )

    // Subtle "Last used" tag lives on the matching provider button.
    expect(screen.getByTestId("cloud-sign-in-official-feishu")).toContainElement(
      screen.getByTestId("cloud-sign-in-last-used")
    )
    // Persistent G15 pending invitation banner.
    expect(screen.getByTestId("cloud-sign-in-pending-invitation")).toHaveTextContent(
      "pendingInvitationBanner"
    )
    // Local profile switcher sits in the quiet footer, not above the heading.
    const footer = screen.getByTestId("cloud-sign-in-footer")
    const trigger = screen.getByTestId("cloud-sign-in-profile-switcher")
    expect(footer).toContainElement(trigger)
    expect(trigger).toHaveTextContent("Work Profile")

    await user.click(trigger)
    expect(screen.getByTestId("cloud-sign-in-profile-popover")).toBeInTheDocument()
    await user.click(screen.getByTestId("cloud-sign-in-profile-option-acct_b"))
    expect(onSelectLocalProfile).toHaveBeenCalledWith("acct_b")

    await user.click(trigger)
    await user.click(screen.getByTestId("cloud-sign-in-manage-profiles"))
    expect(onManageProfiles).toHaveBeenCalledTimes(1)
  })
})
