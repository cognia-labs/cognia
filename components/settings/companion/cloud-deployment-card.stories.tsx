import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { SettingsStack } from "@/components/settings/common/settings-block"
import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"

import { CloudDeploymentCard } from "./cloud-deployment-card"

const OFFICIAL = officialDeployment({
  enabled: "1",
  issuer: "https://id.cognia.cn/api/auth",
  audience: "https://sync.cognia.cn",
})!

const READY: ReadyDeployment = {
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
  ],
  collaborationServiceUrl: "https://collab.acme.internal",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: "https://cognia.acme.internal",
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    local: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    },
  }
}

const meta = {
  title: "Settings/Companion/CloudDeploymentCard",
  component: CloudDeploymentCard,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Cloud deployment configuration card: probes `GET /api/auth/config`, switches between Official Cloud and Self-Hosted gateways, launches the Unified Sign-In Card in-place without reloading, and previews sign-out impact before signing out (G14).",
      },
    },
  },
  decorators: [
    (Story) => (
      <div className="max-w-2xl">
        <SettingsStack>
          <Story />
        </SettingsStack>
      </div>
    ),
  ],
} satisfies Meta<typeof CloudDeploymentCard>

export default meta
type Story = StoryObj<typeof meta>

export const OfficialDefault: Story = {
  args: {
    deps: {
      localAccountId: "acct_a",
      official: () => OFFICIAL,
      storage: memoryStorage(),
      discover: async () => READY,
      readState: async () => ({ status: "signed-out" }),
      requestSignIn: fn(),
    },
  },
}

export const SelfHostedActive: Story = {
  args: {
    deps: {
      localAccountId: "acct_a",
      official: () => OFFICIAL,
      storage: memoryStorage({
        "cognia.cloud.deployment.acct_a": JSON.stringify({
          baseUrl: "https://cognia.acme.internal",
        }),
      }),
      discover: async () => READY,
      readState: async () => ({
        status: "active",
        session: {
          issuer: READY.config.oidc!.issuer,
          clientId: "acme-web",
          resource: READY.config.oidc!.audience,
          scopes: ["openid"],
          accessToken: "tok",
          expiresAt: Date.now() + 3_600_000,
        },
        identity: {
          userId: "usr_ada",
          logtoSubject: "sub_ada",
          displayName: "Ada Lovelace",
          email: "ada@acme.internal",
        },
      }),
      signOut: fn(async () => ({
        localAccountId: "acct_a",
        result: "completed" as const,
        steps: { binding: "done" as const },
        state: "signed-out" as const,
        endSessionUrl: null,
      })),
      requestSignIn: fn(),
      clearHost: fn(async () => true),
    },
  },
}

export const SelfHostedSignedOut: Story = {
  args: {
    deps: {
      localAccountId: "acct_a",
      official: () => OFFICIAL,
      storage: memoryStorage({
        "cognia.cloud.deployment.acct_a": JSON.stringify({
          baseUrl: "https://cognia.acme.internal",
        }),
      }),
      discover: async () => READY,
      readState: async () => ({ status: "signed-out" }),
      requestSignIn: fn(),
      clearHost: fn(async () => true),
    },
  },
}
