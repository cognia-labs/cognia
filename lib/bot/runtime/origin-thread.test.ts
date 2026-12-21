import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import type {
  PluginBotRequirementsV1,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"
import { conversationTarget, repositoryTarget } from "@/lib/policy/action-review/outbound-targets"

import { resolveVerifiedBotOriginThread } from "./origin-thread"

function makeEnvelope(overrides: Partial<BotEventEnvelopeV1> = {}): BotEventEnvelopeV1 {
  return {
    eventId: "ev-1",
    deliveryId: "del-1",
    source: "integration",
    type: "pull_request.opened",
    installationId: "inst-1",
    triggerId: "t1",
    occurredAt: 1000,
    receivedAt: 1000,
    payload: {},
    provenance: { selfProduced: false, depth: 0 },
    ...overrides,
  }
}

describe("resolveVerifiedBotOriginThread", () => {
  const integrationDef: {
    triggers: PluginBotTriggerDef[]
    requires: PluginBotRequirementsV1
  } = {
    triggers: [
      {
        id: "t1",
        kind: "event",
        source: "integration",
        types: ["pull_request.opened"],
        inputCredentialSlot: "gh",
      },
    ],
    requires: { credentials: [{ id: "gh", label: "GitHub" }] },
  }

  const connectorDef: {
    triggers: PluginBotTriggerDef[]
    requires: PluginBotRequirementsV1
  } = {
    triggers: [
      {
        id: "t1",
        kind: "interaction",
        inputCredentialSlot: "im",
      },
    ],
    requires: { credentials: [{ id: "im", label: "IM" }] },
  }

  it("returns PR/issue origin thread for a bound, verified integration trigger (including GHE host)", async () => {
    const target = await resolveVerifiedBotOriginThread(
      {
        installation: { credentialBindings: { gh: { integrationAccountId: "acct-1" } } },
        definition: integrationDef,
        envelope: makeEnvelope({
          binding: { integrationAccountId: "acct-1" },
          resource: { kind: "repository", id: "acme/web" },
          payload: { pull_request: { number: 12 } },
        }),
      },
      { integrationHost: async () => "ghe.internal.example" }
    )
    expect(target).toEqual(repositoryTarget("ghe.internal.example/acme/web", 12))

    const issueTarget = await resolveVerifiedBotOriginThread(
      {
        installation: { credentialBindings: { gh: { integrationAccountId: "acct-1" } } },
        definition: integrationDef,
        envelope: makeEnvelope({
          binding: { integrationAccountId: "acct-1" },
          resource: { kind: "repository", id: "acme/web" },
          payload: { issue: { number: 42 } },
        }),
      },
      { integrationHost: async () => undefined }
    )
    expect(issueTarget).toEqual(repositoryTarget("acme/web", 42))
  })

  it("fails closed for mismatched integration account, unscoped trigger, or non-thread payload", async () => {
    await expect(
      resolveVerifiedBotOriginThread(
        {
          installation: { credentialBindings: { gh: { integrationAccountId: "acct-1" } } },
          definition: integrationDef,
          envelope: makeEnvelope({
            binding: { integrationAccountId: "acct-other" },
            resource: { kind: "repository", id: "acme/web" },
            payload: { pull_request: { number: 12 } },
          }),
        },
        { integrationHost: async () => undefined }
      )
    ).resolves.toBeUndefined()

    await expect(
      resolveVerifiedBotOriginThread(
        {
          installation: { credentialBindings: {} },
          definition: {
            triggers: [{ id: "t1", kind: "event", source: "integration", types: ["push"] }],
          },
          envelope: makeEnvelope({
            binding: { integrationAccountId: "acct-1" },
            resource: { kind: "repository", id: "acme/web" },
            payload: { pull_request: { number: 12 } },
          }),
        },
        { integrationHost: async () => undefined }
      )
    ).resolves.toBeUndefined()

    await expect(
      resolveVerifiedBotOriginThread(
        {
          installation: { credentialBindings: { gh: { integrationAccountId: "acct-1" } } },
          definition: integrationDef,
          envelope: makeEnvelope({
            binding: { integrationAccountId: "acct-1" },
            resource: { kind: "repository", id: "acme/web" },
            payload: { ref: "refs/heads/main" },
          }),
        },
        { integrationHost: async () => undefined }
      )
    ).resolves.toBeUndefined()
  })

  it("returns conversation origin thread for a bound connector trigger only when reply policy is trusted", async () => {
    const trusted = await resolveVerifiedBotOriginThread(
      {
        installation: { credentialBindings: { im: { adapterId: "adp-1" } } },
        definition: connectorDef,
        envelope: makeEnvelope({
          source: "connector",
          type: "connector.inbound",
          binding: { adapterId: "adp-1", conversationKey: "feishu:adp-1:oc_123" },
          payload: { channelKind: "group" },
        }),
      },
      { trustedConnectorReply: async () => true }
    )
    expect(trusted).toEqual(conversationTarget("feishu:adp-1:oc_123"))

    const untrusted = await resolveVerifiedBotOriginThread(
      {
        installation: { credentialBindings: { im: { adapterId: "adp-1" } } },
        definition: connectorDef,
        envelope: makeEnvelope({
          source: "connector",
          type: "connector.inbound",
          binding: { adapterId: "adp-1", conversationKey: "feishu:adp-1:oc_123" },
          payload: { channelKind: "group" },
        }),
      },
      { trustedConnectorReply: async () => false }
    )
    expect(untrusted).toBeUndefined()
  })

  it.each([
    { channelKind: "private", expectedScope: "private" },
    { channelKind: "dm", expectedScope: undefined },
  ])(
    "passes the canonical scope to reply policy for $channelKind",
    async ({ channelKind, expectedScope }) => {
      const conversationKey = "feishu:adp-1:oc_private"
      const trustedConnectorReply = jest.fn(
        async (_adapterId: string, _key: string, scope?: string) => scope === "private"
      )
      const target = await resolveVerifiedBotOriginThread(
        {
          installation: { credentialBindings: { im: { adapterId: "adp-1" } } },
          definition: connectorDef,
          envelope: makeEnvelope({
            source: "connector",
            type: "connector.inbound",
            binding: { adapterId: "adp-1", conversationKey },
            payload: { channelKind },
          }),
        },
        { trustedConnectorReply }
      )
      expect(trustedConnectorReply).toHaveBeenCalledWith("adp-1", conversationKey, expectedScope)
      expect(target).toEqual(expectedScope ? conversationTarget(conversationKey) : undefined)
    }
  )

  it("returns undefined for non-integration/non-connector sources such as schedule or manual", async () => {
    await expect(
      resolveVerifiedBotOriginThread({
        installation: { credentialBindings: {} },
        definition: { triggers: [{ id: "t1", kind: "manual" }] },
        envelope: makeEnvelope({ source: "manual", type: "manual.run" }),
      })
    ).resolves.toBeUndefined()
  })
})
