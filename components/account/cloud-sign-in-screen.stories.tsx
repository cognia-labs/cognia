import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs"
import { useTranslations } from "next-intl"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import type { CollabAccountMembership } from "@/lib/collab/client"
import type { DeploymentDiscovery, ReadyDeployment } from "@/lib/identity/deployment-discovery"
import type { DeploymentSource } from "@/lib/identity/deployment-source"
import { officialDeployment } from "@/lib/identity/official-deployment"
import { extractCallback } from "@/lib/logto/extract-callback"

import {
  CloudSignInScreen,
  type CloudSignInScreenProps,
  type CloudSignInView,
  type LocalProfileSummary,
  type SignInTransportKind,
} from "./cloud-sign-in-screen"

const OFFICIAL = officialDeployment({
  enabled: "1",
  issuer: "https://id.cognia.cn/api/auth",
  audience: "https://sync.cognia.cn",
})!

const SELF_HOSTED: ReadyDeployment = {
  status: "ready",
  baseUrl: "https://cognia.acme.internal",
  config: {
    deploymentMode: "multi-tenant",
    hostId: "host_acme",
    oidc: {
      issuer: "https://auth.acme.internal/oidc",
      webClientId: "acme-web",
      audience: "https://cognia.acme.internal/api",
      scopes: ["openid", "profile", "email"],
    },
  } as unknown as ReadyDeployment["config"],
  social: [
    { provider: "feishu", directSignIn: "social:feishu" },
    { provider: "github", directSignIn: "social:github" },
    { provider: "acme-sso", directSignIn: "sso:acme" },
  ],
  collaborationServiceUrl: "https://collab.acme.internal",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: "https://cognia.acme.internal",
}

const SAMPLE_PROFILES: LocalProfileSummary[] = [
  { id: "acct_work", displayName: "Work Profile", unlocksWithoutPrompt: true },
  { id: "acct_personal", displayName: "Personal Vault", unlocksWithoutPrompt: false },
  { id: "acct_research", displayName: "Research Lab", unlocksWithoutPrompt: true },
]

const SAMPLE_MEMBERSHIPS: CollabAccountMembership[] = [
  {
    orgId: "org_acme",
    orgName: "Acme Engineering",
    userId: "usr_ada",
    orgRole: "owner",
    workspaceCount: 4,
  },
  {
    orgId: "org_design",
    orgName: "Design Systems Guild",
    userId: "usr_ada",
    orgRole: "admin",
    workspaceCount: 2,
  },
  {
    orgId: "org_guest",
    orgName: "Partner Preview",
    userId: "usr_ada",
    orgRole: "member",
    workspaceCount: 1,
  },
]

async function mockProbeServer(source: DeploymentSource): Promise<DeploymentDiscovery> {
  await new Promise((resolve) => setTimeout(resolve, 250))
  const host = source.baseUrl.toLowerCase()
  if (host.includes("single")) {
    return { status: "none", reason: "single-user" }
  }
  if (host.includes("down") || host.includes("fail")) {
    return {
      status: "unavailable",
      reason: "unreachable",
      baseUrl: source.baseUrl,
      message: "Connection refused (ECONNREFUSED)",
    }
  }
  return {
    ...SELF_HOSTED,
    baseUrl: source.baseUrl,
    ...(source.fingerprint ? { fingerprint: source.fingerprint } : {}),
    config: {
      ...SELF_HOSTED.config,
      oidc: {
        ...SELF_HOSTED.config.oidc!,
        issuer: `${source.baseUrl}/oidc`,
      },
    } as ReadyDeployment["config"],
  }
}

/**
 * Interactive end-to-end playground for the Unified Cloud Sign-In Card:
 * - Toggle the in-place Server Picker to switch Official ↔ Self-Hosted (try
 *   probing `https://cognia.acme.internal`, `https://single.local`, or
 *   `https://down.local`)
 * - Click any sign-in method to step into contextual Browser Handoff, expand
 *   the callback paste drawer, and paste `cn.cognia.app:/auth/callback?code=ok&state=st`
 * - Switch active local profiles quietly from the card footer popover
 */
function InteractiveSignInPlayground({
  initialTransport = "desktop",
}: {
  initialTransport?: SignInTransportKind
}) {
  const t = useTranslations("account.cloud")
  const [serverKind, setServerKind] = useState<"official" | "self-hosted">("official")
  const [deployment, setDeployment] = useState<ReadyDeployment>(SELF_HOSTED)
  const [view, setView] = useState<CloudSignInView>({
    kind: "official",
    deployment: OFFICIAL,
    passkeyRecovery: true,
  })
  const [activeProvider, setActiveProvider] = useState<string | null>(null)
  const [lastUsedProvider, setLastUsedProvider] = useState<string | null>("feishu")
  const [activeProfileId, setActiveProfileId] = useState(SAMPLE_PROFILES[0]!.id)
  const [error, setError] = useState<string | null>(null)

  const activeLocalProfile =
    SAMPLE_PROFILES.find((profile) => profile.id === activeProfileId) ?? SAMPLE_PROFILES[0]!

  const homeView = (): CloudSignInView =>
    serverKind === "official"
      ? { kind: "official", deployment: OFFICIAL, passkeyRecovery: true }
      : { kind: "sign-in", deployment, canContinueOffline: true }

  const beginHandoff = (provider: string) => {
    setError(null)
    setActiveProvider(provider)
    if (provider !== "passkey") setLastUsedProvider(provider)
    setView(
      initialTransport === "desktop"
        ? { kind: "awaiting-code" }
        : { kind: "signing-in", canContinueOffline: true }
    )
  }

  return (
    <CloudSignInScreen
      view={view}
      error={error}
      busy={false}
      personName="Ada Lovelace"
      transport={initialTransport}
      activeProvider={activeProvider}
      activeAuthUrl={
        activeProvider
          ? `https://id.cognia.cn/api/auth/authorize?provider=${encodeURIComponent(activeProvider)}&state=st`
          : null
      }
      lastUsedProvider={lastUsedProvider}
      officialAvailable
      currentServerHost={
        serverKind === "official" ? "id.cognia.cn" : new URL(deployment.baseUrl).host
      }
      activeLocalProfile={activeLocalProfile}
      localProfiles={SAMPLE_PROFILES}
      onSelectLocalProfile={(profileId) => setActiveProfileId(profileId)}
      onProbeServer={mockProbeServer}
      onSelectServer={(source) => {
        const next: ReadyDeployment = {
          ...SELF_HOSTED,
          baseUrl: source.baseUrl,
          ...(source.fingerprint ? { fingerprint: source.fingerprint } : {}),
          config: {
            ...SELF_HOSTED.config,
            oidc: {
              ...SELF_HOSTED.config.oidc!,
              issuer: `${source.baseUrl}/oidc`,
            },
          } as ReadyDeployment["config"],
        }
        setDeployment(next)
        setServerKind("self-hosted")
        setError(null)
        setView({ kind: "sign-in", deployment: next, canContinueOffline: true })
      }}
      onUseOfficialServer={() => {
        setServerKind("official")
        setError(null)
        setView({ kind: "official", deployment: OFFICIAL, passkeyRecovery: true })
      }}
      onOfficialProvider={(provider) => beginHandoff(provider)}
      onSocial={(provider) => beginHandoff(provider.provider)}
      onLogto={() => beginHandoff("logto")}
      onManual={() => beginHandoff("logto")}
      onReopenBrowser={fn()}
      onSubmitCode={(pasted) => {
        const parsed = extractCallback(pasted)
        if (!parsed) {
          setError(t("error.callbackMalformed"))
          return
        }
        setError(null)
        setView({ kind: "settling" })
        setTimeout(() => {
          setView(
            serverKind === "self-hosted"
              ? { kind: "choose", memberships: SAMPLE_MEMBERSHIPS }
              : { kind: "official", deployment: OFFICIAL, passkeyRecovery: true }
          )
        }, 650)
      }}
      onCancelCode={() => {
        setError(null)
        setActiveProvider(null)
        setView(homeView())
      }}
      onCancelSignIn={() => {
        setError(null)
        setActiveProvider(null)
        setView(homeView())
      }}
      onRetry={() => {
        setError(null)
        setView(homeView())
      }}
      onContinueOffline={fn()}
      onChoose={() => {
        setError(null)
        setView({ kind: "unaffiliated", deployment, allowClaim: true })
      }}
      onRedeem={fn()}
      onClaim={fn()}
      onSignOut={() => {
        setError(null)
        setActiveProvider(null)
        setView(homeView())
      }}
      onSignInAsOwner={() => setView(homeView())}
      onManageProfiles={fn()}
    />
  )
}

const DEFAULT_ARGS: CloudSignInScreenProps = {
  view: { kind: "official", deployment: OFFICIAL },
  error: null,
  busy: false,
  personName: "Ada Lovelace",
  transport: "desktop",
  activeProvider: null,
  activeAuthUrl: null,
  lastUsedProvider: "feishu",
  hasPendingInvitation: false,
  officialAvailable: true,
  currentServerHost: "id.cognia.cn",
  activeLocalProfile: SAMPLE_PROFILES[0]!,
  localProfiles: SAMPLE_PROFILES,
  onProbeServer: mockProbeServer,
  onSelectServer: fn(),
  onUseOfficialServer: fn(),
  onSelectLocalProfile: fn(),
  onSocial: fn(),
  onOfficialProvider: fn(),
  onLogto: fn(),
  onManual: fn(),
  onReopenBrowser: fn(),
  onSubmitCode: fn(),
  onCancelCode: fn(),
  onCancelSignIn: fn(),
  onRetry: fn(),
  onContinueOffline: fn(),
  onChoose: fn(),
  onRedeem: fn(),
  onRetryInvitation: fn(),
  onContinueCurrent: fn(),
  onClaim: fn(),
  onSignOut: fn(),
  onSignInAsOwner: fn(),
  onManageProfiles: fn(),
}

const meta = {
  title: "Account/CloudSignInScreen",
  component: CloudSignInScreen,
  tags: ["autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Unified 440px Cloud Sign-In Card covering Official Cognia Cloud, Self-Hosted deployments, in-place Server Picker with live `/api/auth/config` probing, platform-aware Browser Handoff with progressive callback paste validation, organization selection, unaffiliated segmented Invite/Claim tabs, G2 ownership conflict resolution, G15 pending-invitation banners, and a quiet footer local profile switcher popover.",
      },
    },
  },
  args: DEFAULT_ARGS,
  argTypes: {
    transport: {
      control: "inline-radio",
      options: ["desktop", "web", "mobile"],
      description: "Runtime shell transport shaping Browser Handoff copy and fallback controls.",
    },
    busy: { control: "boolean", description: "Disables primary actions while a request runs." },
    hasPendingInvitation: {
      control: "boolean",
      description: "Shows the persistent G15 pending organization invitation banner.",
    },
    officialAvailable: {
      control: "boolean",
      description: "Whether the in-place Server Picker offers switching back to Official Cloud.",
    },
    lastUsedProvider: {
      control: "select",
      options: [null, "feishu", "github", "google", "apple", "logto"],
      description: "Renders a subtle muted Last used tag on the matching provider button.",
    },
    error: { control: "text", description: "Inline error banner message." },
  },
} satisfies Meta<typeof CloudSignInScreen>

export default meta
type Story = StoryObj<typeof meta>

/** Full interactive demo: switch servers in-place, probe gateways, step through handoff & footer profile switching. */
export const InteractiveFlow: Story = {
  render: (args) => <InteractiveSignInPlayground initialTransport={args.transport ?? "desktop"} />,
}

/** Default Cognia Cloud official sign-in with subtle "Last used" tag and quiet footer profile switcher. */
export const OfficialCloud: Story = {}

/** Capability-gated cloud passkey recovery (G5) offered below social providers. */
export const OfficialWithPasskeyRecovery: Story = {
  args: {
    view: {
      kind: "official",
      deployment: OFFICIAL,
      passkeyRecovery: true,
    },
  },
}

/** Expired official session showing the structured reauthentication notice banner. */
export const OfficialReauthExpired: Story = {
  args: {
    view: {
      kind: "official",
      deployment: OFFICIAL,
      reauth: "expired",
    },
  },
}

/** Official service with no social providers enabled and no recovery passkey. */
export const OfficialNoProviders: Story = {
  args: {
    view: {
      kind: "official",
      deployment: OFFICIAL,
      enabledProviders: [],
      passkeyRecovery: false,
    },
    lastUsedProvider: null,
  },
}

/** Self-hosted organization gateway with social providers, Logto fallback, and collapsible manual OIDC config. */
export const SelfHostedDeployment: Story = {
  args: {
    view: {
      kind: "sign-in",
      deployment: SELF_HOSTED,
      canContinueOffline: true,
    },
    currentServerHost: "cognia.acme.internal",
    lastUsedProvider: "github",
  },
}

/** Self-hosted sign-in carrying a persistent pending organization invitation banner (G15). */
export const SelfHostedWithPendingInvitation: Story = {
  args: {
    view: {
      kind: "sign-in",
      deployment: SELF_HOSTED,
      canContinueOffline: true,
    },
    currentServerHost: "cognia.acme.internal",
    lastUsedProvider: "github",
    hasPendingInvitation: true,
  },
}

/** Desktop browser handoff with App ⇄ Provider bridge, 3-step stepper, Reopen/Copy, quiet cancel, and collapsible callback paste drawer. */
export const HandoffDesktopAwaitingCode: Story = {
  args: {
    view: { kind: "awaiting-code" },
    transport: "desktop",
    activeProvider: "github",
    activeAuthUrl: "https://id.cognia.cn/api/auth/authorize?provider=github&state=st-demo",
  },
}

/** Web browser popup handoff with popup-blocked recovery actions (no desktop paste drawer). */
export const HandoffWebPopup: Story = {
  args: {
    view: { kind: "signing-in", canContinueOffline: true },
    transport: "web",
    activeProvider: "feishu",
    activeAuthUrl: "https://id.cognia.cn/api/auth/authorize?provider=feishu&state=st-web",
  },
}

/** Capacitor mobile in-app browser handoff at narrow mobile viewport. */
export const HandoffMobileInApp: Story = {
  args: {
    view: { kind: "signing-in", canContinueOffline: true },
    transport: "mobile",
    activeProvider: "apple",
    activeAuthUrl: null,
  },
  parameters: { viewport: { defaultViewport: "mobile1" } },
}

/** Step 3 of handoff: verifying session and looking up organization memberships. */
export const HandoffSettling: Story = {
  args: {
    view: { kind: "settling" },
    activeProvider: "github",
    currentServerHost: "cognia.acme.internal",
  },
}

/** Organization selector when the signed-in person belongs to multiple organizations. */
export const ChooseOrganization: Story = {
  args: {
    view: { kind: "choose", memberships: SAMPLE_MEMBERSHIPS },
    currentServerHost: "cognia.acme.internal",
  },
}

/** Signed-in unaffiliated user on a bootstrap-enabled deployment with segmented Invite / Claim tabs. */
export const UnaffiliatedWithClaim: Story = {
  args: {
    view: { kind: "unaffiliated", deployment: SELF_HOSTED, allowClaim: true },
    currentServerHost: "cognia.acme.internal",
  },
}

/** Signed-in unaffiliated user on an invite-only deployment (no Claim tab). */
export const UnaffiliatedInviteOnly: Story = {
  args: {
    view: { kind: "unaffiliated", deployment: SELF_HOSTED, allowClaim: false },
    currentServerHost: "cognia.acme.internal",
  },
}

/** Profile ownership conflict card (G2): 3 clear paths forward, zero data overwritten, never offers sign-out. */
export const ProfileOwnershipConflictG2: Story = {
  args: {
    view: { kind: "bound-to-another", ownerName: "Ada Lovelace" },
    currentServerHost: "id.cognia.cn",
  },
}

/** Pending invitation held while identity provider is unreachable, waiting to auto-resume online (G15). */
export const InvitationWaitingForNetworkG15: Story = {
  args: {
    view: { kind: "invitation-failed", waitingForNetwork: true },
    currentServerHost: "cognia.acme.internal",
  },
}

/** Organization invitation opened while connected to Official Cloud: offers direct Switch server entry. */
export const InvitationNeedsDeployment: Story = {
  args: {
    view: { kind: "invitation-failed", needsDeployment: true },
    currentServerHost: "id.cognia.cn",
  },
}

/** Self-hosted gateway unreachable: Retry, Switch server, or Continue offline. */
export const ServerUnavailable: Story = {
  args: {
    view: {
      kind: "unavailable",
      baseUrl: "https://cognia.acme.internal",
      message: "503 Service Unavailable",
      canContinueOffline: true,
    },
    currentServerHost: "cognia.acme.internal",
  },
}

/** Discovery checking state at initial mount. */
export const Checking: Story = {
  args: {
    view: { kind: "checking", canContinueOffline: true },
    currentServerHost: null,
  },
}

/** In-place Server Picker opened with a live-probed self-hosted gateway result ready to connect. */
export const ServerPickerProbed: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId("cloud-sign-in-switch-server"))
    await userEvent.type(
      canvas.getByTestId("cloud-sign-in-server-url"),
      "https://cognia.acme.internal"
    )
    await userEvent.click(canvas.getByTestId("cloud-sign-in-server-probe"))
    await expect(await canvas.findByTestId("cloud-sign-in-server-connect")).toBeVisible()
  },
}

/** Desktop browser handoff with the progressive callback paste drawer expanded and live URL validation active. */
export const HandoffPasteExpanded: Story = {
  args: {
    view: { kind: "awaiting-code" },
    transport: "desktop",
    activeProvider: "github",
    activeAuthUrl: "https://id.cognia.cn/api/auth/authorize?provider=github&state=st-demo",
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId("cloud-sign-in-paste-toggle"))
    await userEvent.type(
      canvas.getByTestId("cloud-sign-in-code-input"),
      "cn.cognia.app:/auth/callback?code=auth_9f8e7d&state=st-demo"
    )
    await expect(canvas.getByTestId("cloud-sign-in-code-status")).toBeVisible()
  },
}

/** Quiet footer upward local profile switcher popover opened for visual inspection. */
export const FooterProfilePopoverOpen: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId("cloud-sign-in-profile-switcher"))
    await waitFor(() =>
      expect(within(document.body).getByTestId("cloud-sign-in-profile-popover")).toBeVisible()
    )
  },
}

/** Mobile viewport check for responsive spacing, safe-area padding, and footer truncation. */
export const MobileViewport: Story = {
  args: {
    view: { kind: "official", deployment: OFFICIAL, passkeyRecovery: true },
    activeLocalProfile: {
      id: "acct_long",
      displayName: "Maxqian 的移动个人工作空间",
      unlocksWithoutPrompt: true,
    },
  },
  parameters: { viewport: { defaultViewport: "mobile1" } },
}
