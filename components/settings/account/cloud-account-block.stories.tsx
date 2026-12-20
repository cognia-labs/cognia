import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { SettingsStack } from "@/components/settings/common/settings-block"
import type { ReadyDeployment } from "@/lib/identity/deployment-discovery"
import { officialDeployment } from "@/lib/identity/official-deployment"
import type { OrgSwitchSnapshot } from "@/lib/identity/org-switch"
import type { LogtoSession } from "@/lib/logto/client"

import { CloudAccountBlock } from "./cloud-account-block"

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

const OFFICIAL_SESSION: LogtoSession = {
  issuer: OFFICIAL.issuer,
  clientId: OFFICIAL.nativeClientId,
  resource: OFFICIAL.audience,
  scopes: ["openid", "profile", "email"],
  accessToken: "tok_official",
  expiresAt: Date.now() + 3_600_000,
}

const SELF_HOSTED_SESSION: LogtoSession = {
  issuer: SELF_HOSTED.config.oidc!.issuer,
  clientId: "acme-web",
  resource: SELF_HOSTED.config.oidc!.audience,
  scopes: ["openid", "profile", "email"],
  accessToken: "tok_acme",
  expiresAt: Date.now() + 3_600_000,
}

function makeDeps(snapshot: OrgSwitchSnapshot) {
  return {
    loadSnapshot: async () => snapshot,
    readLastKnown: async () =>
      snapshot.state.status === "offline" || snapshot.state.status === "reauth-required"
        ? {
            localAccountId: "acct_a",
            userId: "usr_ada",
            logtoSubject: "sub_ada",
            logtoIssuer: OFFICIAL.issuer,
            displayName: "Ada Lovelace",
            email: "ada@cognia.cn",
            boundAt: Date.now() - 86_400_000,
            updatedAt: Date.now() - 3_600_000,
          }
        : null,
    readOrgName: async () => "Acme Engineering",
    requestSignIn: fn(),
  }
}

const meta = {
  title: "Settings/Account/CloudAccountBlock",
  component: CloudAccountBlock,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Cognia cloud identity summary block inside Settings → Account Overview. Displays deployment, semantic standing badge, person/organization metadata, and direct sign-in into the Unified Sign-In Card for both Official Cloud and Self-Hosted deployments.",
      },
    },
  },
  args: {
    localAccountId: "acct_a",
    onOpenIdentity: fn(),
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
} satisfies Meta<typeof CloudAccountBlock>

export default meta
type Story = StoryObj<typeof meta>

export const SignedInOfficial: Story = {
  args: {
    deps: makeDeps({
      discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
      state: {
        status: "active",
        session: OFFICIAL_SESSION,
        identity: {
          userId: "usr_ada",
          logtoSubject: "sub_ada",
          displayName: "Ada Lovelace",
          email: "ada@cognia.cn",
        },
      },
      memberships: null,
      membershipsError: null,
    }),
  },
}

export const SignedInSelfHosted: Story = {
  args: {
    deps: makeDeps({
      discovery: SELF_HOSTED,
      state: {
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
  },
}

export const SignedOutOfficial: Story = {
  args: {
    deps: makeDeps({
      discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
      state: { status: "signed-out" },
      memberships: null,
      membershipsError: null,
    }),
  },
}

export const SignedOutSelfHosted: Story = {
  args: {
    deps: makeDeps({
      discovery: SELF_HOSTED,
      state: { status: "signed-out" },
      memberships: null,
      membershipsError: null,
    }),
  },
}

export const ReauthRequired: Story = {
  args: {
    deps: makeDeps({
      discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
      state: {
        status: "reauth-required",
        reason: "expired",
        sessionMetadata: {
          issuer: OFFICIAL.issuer,
          clientId: OFFICIAL.nativeClientId,
          resource: OFFICIAL.audience,
          scopes: ["openid"],
        },
      },
      memberships: null,
      membershipsError: null,
    }),
  },
}

export const OfflineLastKnown: Story = {
  args: {
    deps: makeDeps({
      discovery: { status: "official", deployment: OFFICIAL, reason: "no-host" },
      state: {
        status: "offline",
        sessionMetadata: {
          issuer: OFFICIAL.issuer,
          clientId: OFFICIAL.nativeClientId,
          resource: OFFICIAL.audience,
          scopes: ["openid"],
        },
      },
      memberships: null,
      membershipsError: null,
    }),
  },
}

export const OtherDeployment: Story = {
  args: {
    deps: makeDeps({
      discovery: SELF_HOSTED,
      state: {
        status: "active",
        session: OFFICIAL_SESSION,
        identity: {
          userId: "usr_ada",
          logtoSubject: "sub_ada",
          displayName: "Ada Lovelace",
        },
      },
      memberships: null,
      membershipsError: null,
    }),
  },
}

export const Checking: Story = {
  args: {
    deps: {
      loadSnapshot: () => new Promise(() => {}),
    },
  },
}
