import type { Meta, StoryObj } from "@storybook/nextjs"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  AccountDeletionError,
  type OfficialDeletionState,
} from "@/lib/identity/official-account-deletion"
import { officialDeployment } from "@/lib/identity/official-deployment"
import type { LogtoSession } from "@/lib/logto/client"

import {
  OfficialAccountDeletion,
  type OfficialAccountDeletionProps,
} from "./official-account-deletion"

const OFFICIAL = officialDeployment({
  enabled: "1",
  issuer: "https://id.cognia.cn/api/auth",
  audience: "https://sync.cognia.cn",
})!

const FAKE_JWT = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ sub: "usr_ada" }))
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "")}.sig`

const SESSION: LogtoSession = {
  issuer: OFFICIAL.issuer,
  clientId: OFFICIAL.nativeClientId,
  resource: OFFICIAL.audience,
  accessToken: FAKE_JWT,
  scopes: ["openid", "profile", "email"],
  issuerKind: "oidc",
}

const DAY_MS = 24 * 60 * 60 * 1000

function withState(state: OfficialDeletionState): Pick<OfficialAccountDeletionProps, "deps"> {
  return {
    deps: {
      read: async () => state,
      resolveSession: async () => SESSION,
      readConfig: async () => ({ providers: ["feishu", "github"], passkeyRecovery: true }),
    },
  }
}

const meta = {
  title: "Account/OfficialAccountDeletion",
  component: OfficialAccountDeletion,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Official Cognia account deletion control inside `AccountIdentityTab` (ADR-0215 §10, G6). Verifies server-declared cooling-off confirmation (`confirmsCoolingOffDays`), pauses new requests when the service lacks period verification, and preserves local device data.",
      },
    },
  },
  args: {
    deployment: OFFICIAL,
    session: SESSION,
    localAccountId: "acct_a",
  },
  decorators: [
    (Story) => (
      <div className="max-w-lg">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OfficialAccountDeletion>

export default meta
type Story = StoryObj<typeof meta>

/** Modern identity Worker supporting confirmed 30-day cooling-off window. */
export const ReadyToRequest: Story = {
  args: withState({
    status: "none",
    coolingOffDays: 30,
    confirmsCoolingOffDays: true,
  }),
}

/** Inline confirmation expanded showing what is erased in the cloud vs. kept locally. */
export const ConfirmingInline: Story = {
  args: ReadyToRequest.args,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(await canvas.findByTestId("official-account-deletion-start"))
    await waitFor(() =>
      expect(canvas.getByTestId("official-account-deletion-confirm")).toBeVisible()
    )
  },
}

/** Legacy service without cooling-off confirmation (G6): new requests paused safely. */
export const PausedLegacyServiceG6: Story = {
  args: withState({
    status: "none",
    coolingOffDays: 30,
  }),
}

/** Deletion scheduled during cooling-off period with one-click cancellation. */
export const PendingDeletion: Story = {
  args: withState({
    status: "pending",
    requestedAt: "2026-10-05T00:00:00.000Z",
    purgeAfter: new Date(Date.parse("2026-10-05T00:00:00.000Z") + 30 * DAY_MS).toISOString(),
    coolingOffDays: 30,
    confirmsCoolingOffDays: true,
  }),
}

/** Cooling-off elapsed and deletion purge is actively executing (no cancel action). */
export const PurgingInProgress: Story = {
  args: withState({
    status: "purging",
    coolingOffDays: 30,
    confirmsCoolingOffDays: true,
  }),
}

/** Read failure when the account service is unreachable, offering a manual retry. */
export const ServiceUnreachable: Story = {
  args: {
    deps: {
      read: async () => {
        throw new AccountDeletionError("offline", "network offline")
      },
      resolveSession: async () => SESSION,
    },
  },
}
