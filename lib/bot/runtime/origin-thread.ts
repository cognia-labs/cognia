/**
 * Resolve a Bot delivery's verified ADR-0239 `originThread` from its bound
 * trigger and host-side policy state.
 *
 * Only a bound, verified trigger whose current binding still matches the
 * delivery envelope may supply an `originThread`:
 *   - `integration` triggers: require a `"bound"` input binding matching
 *     `envelope.binding.integrationAccountId`, a `repository` resource, and a
 *     positive integer `pull_request.number` or `issue.number` in payload.
 *   - `connector` triggers: require a `"bound"` input binding matching
 *     `envelope.binding.adapterId`, a `conversationKey`, and an effective
 *     connector routing policy that permits unattended auto-reply (`"ai-run"`).
 *
 * Unscoped installations, `draft-prepare` / `manual-store` / `off` chats, and
 * manual/scheduled/workflow/desktop/bot triggers return `undefined` (fail closed).
 */

import type { BotInstallationRow } from "@/lib/db/bot-types"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import type {
  PluginBotRequirementsV1,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"
import type { ChannelKind } from "@cognia/plugin-contract/types/connectors/event"

import { resolveBotInputBinding } from "@/lib/bot/events/input-binding"
import { githubWebHost } from "@/lib/policy/action-review/github-targets"
import type { OutboundTarget } from "@/lib/policy/action-review/outbound-targets"
import { verifiedBotOriginThread } from "@/lib/policy/action-review/plan-context"

const VALID_CHANNEL_KINDS = new Set<ChannelKind>(["private", "group", "thread", "channel"])

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

function payloadThreadNumber(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return undefined
  const record = payload as Record<string, unknown>
  const numberOf = (key: string) => {
    const nested = record[key]
    return nested && typeof nested === "object"
      ? positiveInt((nested as Record<string, unknown>).number)
      : undefined
  }
  return numberOf("pull_request") ?? numberOf("issue")
}

function payloadChannelKind(payload: unknown): ChannelKind | undefined {
  if (!payload || typeof payload !== "object") return undefined
  const raw = (payload as Record<string, unknown>).channelKind
  return typeof raw === "string" && VALID_CHANNEL_KINDS.has(raw as ChannelKind)
    ? (raw as ChannelKind)
    : undefined
}

async function defaultIntegrationHost(integrationAccountId: string): Promise<string | undefined> {
  try {
    const [{ getDb }, { githubHostForSession }] = await Promise.all([
      import("@/lib/db/schema"),
      import("@/lib/integrations/github-auth"),
    ])
    const account = await getDb().integrationAccounts.get(integrationAccountId)
    if (!account) return undefined
    if (account.providerId !== "github-app" && account.providerId !== "github-pat") {
      return undefined
    }
    const host = await githubHostForSession(account.authSessionId)
    return host?.apiBaseUrl ? githubWebHost(host.apiBaseUrl) : undefined
  } catch {
    return undefined
  }
}

async function defaultTrustedConnectorReply(
  adapterId: string,
  conversationKey: string,
  channelKind?: ChannelKind
): Promise<boolean> {
  try {
    const [
      { getAdapterInstance },
      { readForResolution },
      { resolveCharacterById },
      { resolveBinding },
      { resolveInboundActivationPolicy },
      { resolveImEffectiveConfig },
      { routeInboundFromComposition, toRouteDecision },
    ] = await Promise.all([
      import("@/lib/db/adapter-instances"),
      import("@/lib/db/conversation-overrides"),
      import("@/lib/db/characters"),
      import("@/lib/connectors/policy-resolve"),
      import("@/lib/connectors/conversation-admission"),
      import("@/lib/connectors/effective-config"),
      import("@/lib/connectors/mode-router"),
    ])
    const adapter = await getAdapterInstance(adapterId)
    if (!adapter) return false
    const override = (await readForResolution(conversationKey)) ?? null
    if (resolveInboundActivationPolicy(adapter, override ?? undefined) === "off") return false
    const charId = override?.characterDisabled
      ? undefined
      : (override?.characterId ?? adapter.defaultCharacterId)
    const character = charId ? ((await resolveCharacterById(charId)) ?? null) : null
    const resolved = resolveBinding({ adapter, character, override })
    const axes = resolveImEffectiveConfig({
      adapter,
      override,
      rule: null,
      system: {
        mode: resolved.mode,
        characterId: resolved.characterId,
        modeSource:
          resolved.modeSource === "conversation-override" ? undefined : resolved.modeSource,
      },
      scope: channelKind,
    })
    const decision = toRouteDecision(
      routeInboundFromComposition({
        engagement: axes.engagement.effective,
        autonomy: axes.autonomy.effective,
        evalResult: { matched: true, blocked: false },
        storeUnmatchedInDraftMode: resolved.trigger.storeUnmatchedInDraftMode,
      })
    )
    return decision === "ai-run"
  } catch {
    return false
  }
}

export interface ResolveBotOriginThreadDeps {
  integrationHost?: (integrationAccountId: string) => Promise<string | undefined>
  trustedConnectorReply?: (
    adapterId: string,
    conversationKey: string,
    channelKind?: ChannelKind
  ) => Promise<boolean>
}

export async function resolveVerifiedBotOriginThread(
  input: {
    installation: Pick<BotInstallationRow, "credentialBindings" | "triggerInputSlots">
    definition: { triggers: readonly PluginBotTriggerDef[]; requires?: PluginBotRequirementsV1 }
    envelope: BotEventEnvelopeV1
  },
  deps: ResolveBotOriginThreadDeps = {}
): Promise<OutboundTarget | undefined> {
  const { installation, definition, envelope } = input
  const trigger = definition.triggers.find((candidate) => candidate.id === envelope.triggerId)
  if (!trigger) return undefined
  const binding = resolveBotInputBinding(installation, definition, trigger)
  if (binding.kind !== "bound") return undefined

  if (envelope.source === "integration") {
    const accountId = binding.integrationAccountId
    if (!accountId || accountId !== envelope.binding?.integrationAccountId) return undefined
    if (envelope.resource?.kind !== "repository" || !envelope.resource.id.trim()) return undefined
    const thread = payloadThreadNumber(envelope.payload)
    if (!thread) return undefined
    const host = await (deps.integrationHost ?? defaultIntegrationHost)(accountId)
    return verifiedBotOriginThread({
      source: "integration",
      bindingVerified: true,
      repository: envelope.resource.id,
      thread,
      ...(host ? { host } : {}),
    })
  }

  if (envelope.source === "connector") {
    const adapterId = binding.adapterId
    const conversationKey = envelope.binding?.conversationKey
    if (!adapterId || adapterId !== envelope.binding?.adapterId || !conversationKey) {
      return undefined
    }
    const trusted = await (deps.trustedConnectorReply ?? defaultTrustedConnectorReply)(
      adapterId,
      conversationKey,
      payloadChannelKind(envelope.payload)
    )
    return verifiedBotOriginThread({
      source: "connector",
      bindingVerified: true,
      trustedReplyToOrigin: trusted,
      conversationKey,
    })
  }

  return undefined
}
