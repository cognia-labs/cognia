import type { Meta, StoryObj } from "@storybook/nextjs"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"
import type { LogtoSession } from "@/lib/logto/client"
import { makeAccountSet } from "@/lib/storybook/fixtures/account"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAccountStore } from "@/stores/account/account-store"

import { AccountIdentityTab } from "./account-identity-tab"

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
  social: [
    { provider: "feishu", directSignIn: "social:feishu" },
    { provider: "github", directSignIn: "social:github" },
  ],
  collaborationServiceUrl: "https://collab.acme.internal",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: "https://cognia.acme.internal",
}

const SELF_HOSTED_SESSION: LogtoSession = {
  issuer: SELF_HOSTED.config.oidc!.issuer,
  clientId: "acme-web",
  resource: SELF_HOSTED.config.oidc!.audience,
  scopes: ["openid", "profile", "email"],
  accessToken: "tok_acme",
  expiresAt: Date.now() + 3_600_000,
}

const meta = {
  title: "Account/AccountIdentityTab",
  component: AccountIdentityTab,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Identity tab inside `AccountManageDialog` (and mobile `/me/cloud-account`). Shows active cloud identity, organization switcher for self-hosted deployments, direct sign-in without full-page reload, and an impact-preview sign-out confirmation dialog (G14).",
      },
    },
  },
  args: {
    account: activeAccount,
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
      <div className="max-w-lg">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AccountIdentityTab>

export default meta
type Story = StoryObj<typeof meta>

/** Signed-out official profile ready to launch the Unified Sign-In Card in-place. */
export const OfficialSignedOut: Story = {
  args: {
    deps: {
      discover: async () => ({ status: "official", deployment: OFFICIAL, reason: "no-host" }),
      readState: async () => ({ status: "signed-out" }),
      requestSignIn: fn(),
      hostLink: { host: { isDesktop: () => false } },
    },
  },
}

/** Signed-in self-hosted user with multi-organization switching. */
export const SelfHostedOrganizations: Story = {
  args: {
    deps: {
      discover: async () => SELF_HOSTED,
      readState: async () => ({
        status: "active",
        session: SELF_HOSTED_SESSION,
        identity: {
          userId: "usr_ada",
          logtoSubject: "sub_ada",
          displayName: "Ada Lovelace",
          email: "ada@acme.internal",
          orgId: "org_acme",
          orgRole: "owner",
        },
      }),
      listMemberships: async () => ({
        memberships: [
          {
            orgId: "org_acme",
            orgName: "Acme Engineering",
            userId: "usr_ada",
            logtoOrganizationId: "lo_acme",
            workspaceCount: 4,
          },
          {
            orgId: "org_design",
            orgName: "Design Guild",
            userId: "usr_ada",
            logtoOrganizationId: "lo_design",
            workspaceCount: 2,
          },
        ],
        identities: [],
      }),
      adopt: fn(async () => ({}) as never),
      signOut: fn(async () => ({
        localAccountId: activeAccount.id,
        result: "completed" as const,
        steps: { binding: "done" as const, hostLink: "done" as const, botLinks: "done" as const },
        state: "signed-out" as const,
        endSessionUrl: null,
      })),
      requestSignIn: fn(),
      hostLink: { host: { isDesktop: () => false } },
    },
  },
}

/** Sign-out impact preview dialog (G14) opened to verify what clears vs what stays on this device. */
export const SignOutImpactPreviewOpen: Story = {
  args: SelfHostedOrganizations.args,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByTestId("account-identity-sign-out"))
    await waitFor(() =>
      expect(within(document.body).getByTestId("account-identity-sign-out-keeps")).toBeVisible()
    )
  },
}
