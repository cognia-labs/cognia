import { useEffect, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs"

import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"
import { forgetOfficialPromptDecision } from "@/lib/identity/official-sign-in-prompt"
import { requestCloudSignIn } from "@/lib/identity/sign-in-request"
import { makeAccountSet } from "@/lib/storybook/fixtures/account"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAccountStore } from "@/stores/account/account-store"

import { CloudSignInGate, forgetOfflineChoice } from "./cloud-sign-in-gate"

const accounts = makeAccountSet()
const activeAccount = accounts[0]!

const OFFICIAL = officialDeployment({
  enabled: "1",
  issuer: "https://id.cognia.cn/api/auth",
  audience: "https://sync.cognia.cn",
})!

const SELF_HOSTED = {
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
    signaling: { url: "wss://cognia.acme.internal/signaling", iceServers: [] },
  },
  social: [
    { provider: "feishu", directSignIn: "social:feishu" },
    { provider: "github", directSignIn: "social:github" },
  ],
  collaborationServiceUrl: "https://collab.acme.internal",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: "https://cognia.acme.internal",
} satisfies ReadyDeployment

function ProtectedApp() {
  return (
    <div className="flex min-h-[420px] items-center justify-center bg-background text-sm text-muted-foreground">
      Protected Cognia workspace (cloud gate passed)
    </div>
  )
}

/**
 * In `storybook dev` (`NODE_ENV=development`), `CloudSignInGate` skips boot
 * gating by default (`isDevLocalAccountEnabled`). Requesting sign-in through
 * the real Settings event channel displays the gate in both dev and built
 * Storybook bundles.
 */
function RequestGateOnMount({ children }: { children: ReactNode }) {
  useEffect(() => {
    const id = setTimeout(() => requestCloudSignIn(activeAccount.id), 0)
    return () => clearTimeout(id)
  }, [])
  return <>{children}</>
}

const meta = {
  title: "Account/CloudSignInGate",
  component: CloudSignInGate,
  tags: ["autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Live `CloudSignInGate` wiring over `CloudSignInScreen` using injected discovery and session seams (`deps`) so Official Cloud, Self-Hosted, and Pass-Through gate states can be exercised end-to-end inside Storybook.",
      },
    },
  },
  args: {
    children: <ProtectedApp />,
  },
  beforeEach: () => {
    forgetOfflineChoice(activeAccount.id)
    forgetOfficialPromptDecision(activeAccount.id)
    resetStore(useAccountStore)
    seedStore(useAccountStore, {
      accounts,
      activeAccountId: activeAccount.id,
      unlockedAccountId: activeAccount.id,
      loaded: true,
      locked: false,
    })
  },
} satisfies Meta<typeof CloudSignInGate>

export default meta
type Story = StoryObj<typeof meta>

/** Fresh local profile routed to Official Cognia Cloud with live provider config and footer profile switcher. */
export const OfficialGate: Story = {
  decorators: [
    (Story) => (
      <RequestGateOnMount>
        <Story />
      </RequestGateOnMount>
    ),
  ],
  args: {
    deps: {
      pathname: "/",
      profile: "desktop",
      discover: async () => ({ status: "official", deployment: OFFICIAL, reason: "no-host" }),
      readState: async () => ({ status: "signed-out" }),
      readOfficialConfig: async () => ({
        providers: ["feishu", "github", "google", "apple"],
        passkeyRecovery: true,
      }),
      probeServer: async (source) => ({
        ...SELF_HOSTED,
        baseUrl: source.baseUrl,
      }),
      reconcile: async () => "nothing-to-do",
    },
  },
}

/** Local profile pointed at a self-hosted multi-tenant organization deployment. */
export const SelfHostedGate: Story = {
  decorators: [
    (Story) => (
      <RequestGateOnMount>
        <Story />
      </RequestGateOnMount>
    ),
  ],
  args: {
    deps: {
      pathname: "/",
      profile: "desktop",
      discover: async () => SELF_HOSTED,
      readState: async () => ({ status: "signed-out" }),
      probeServer: async (source) => ({
        ...SELF_HOSTED,
        baseUrl: source.baseUrl,
      }),
      configureHost: async ({ gatewayUrl, fingerprint }) => ({
        gatewayUrl,
        fingerprint,
        issuer: SELF_HOSTED.config.oidc.issuer,
        audience: SELF_HOSTED.config.oidc.audience,
        savedAt: Date.now(),
      }),
      clearHost: async () => true,
      reconcile: async () => "nothing-to-do",
    },
  },
}

/** Single-user / no cloud deployment: gate passes straight through to the workspace. */
export const PassedThrough: Story = {
  args: {
    deps: {
      pathname: "/",
      profile: "desktop",
      discover: async () => ({ status: "none", reason: "single-user" }),
      reconcile: async () => "nothing-to-do",
    },
  },
}
