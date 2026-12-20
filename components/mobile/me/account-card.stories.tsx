import type { Meta, StoryObj } from "@storybook/nextjs"

import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"
import type { OrgSwitchSnapshot } from "@/lib/identity/org-switch"
import { makeAccountSet } from "@/lib/storybook/fixtures/account"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAccountStore } from "@/stores/account/account-store"

import { AccountCard } from "./account-card"

const accounts = makeAccountSet()
const activeAccount = accounts[0]!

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
  social: [],
  collaborationServiceUrl: "https://collab.acme.internal",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: "https://cognia.acme.internal",
}

function withSnapshot(snapshot: OrgSwitchSnapshot) {
  return {
    deps: {
      loadSnapshot: async () => snapshot,
    },
  }
}

const meta = {
  title: "Mobile/Me/AccountCard",
  component: AccountCard,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Mobile `/me` top identity card separating real Cognia Cloud identity (`/me/cloud-account`) from optional Anthropic model subscription (`/me/subscription`), fixing G1/G9.",
      },
    },
  },
  beforeEach: () => {
    resetStore(useAccountStore)
    seedStore(useAccountStore, {
      accounts,
      activeAccountId: activeAccount.id,
      unlockedAccountId: activeAccount.id,
      loaded: true,
      locked: false,
    })
  },
  decorators: [
    (Story) => (
      <div className="w-[360px]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AccountCard>

export default meta
type Story = StoryObj<typeof meta>

/** Local-only profile with no Cognia Cloud session yet. */
export const LocalOnlySignedOut: Story = {
  args: withSnapshot({
    discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
    state: { status: "signed-out" },
    memberships: null,
    membershipsError: null,
  }),
}

/** Signed in to Cognia Official Cloud without needing a model subscription. */
export const SignedInOfficial: Story = {
  args: withSnapshot({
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
  }),
}

/** Signed in to a self-hosted organization deployment showing active org name. */
export const SignedInSelfHosted: Story = {
  args: withSnapshot({
    discovery: SELF_HOSTED,
    state: {
      status: "active",
      session: {
        issuer: SELF_HOSTED.config.oidc!.issuer,
        clientId: "acme-web",
        resource: SELF_HOSTED.config.oidc!.audience,
        scopes: ["openid"],
        accessToken: "tok",
        expiresAt: Date.now() + 3_600_000,
      },
      identity: {
        userId: "usr_ada",
        logtoSubject: "sub_ada",
        displayName: "Ada Lovelace",
        email: "ada@acme.example",
        orgId: "org_acme",
        orgRole: "owner",
      },
    },
    memberships: [
      {
        orgId: "org_acme",
        orgName: "Acme Engineering",
        userId: "usr_ada",
        orgRole: "owner",
        workspaceCount: 4,
      },
    ],
    membershipsError: null,
  }),
}

/** Cognia session expired and needs renewal. */
export const ReauthRequired: Story = {
  args: withSnapshot({
    discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
    state: { status: "reauth-required", reason: "expired", sessionMetadata: null },
    memberships: null,
    membershipsError: null,
  }),
}
