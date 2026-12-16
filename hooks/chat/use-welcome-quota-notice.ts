"use client"

/**
 * The welcome's quota notice (ADR-0270 amendment A1): the account the
 * composer's next send uses is out of quota.
 *
 * Unlike the missing-model notice, this one belongs to a route, and each pane
 * has its own: the home welcome sends on the welcome draft's character and
 * model, an empty conversation on its own. So it is not a queue source. The
 * pane computes it here and weighs it against the queue's notice by priority
 * (`useCurrentWelcomeNotice`).
 *
 * It only speaks where the route can be matched to a quota reading:
 *
 * - the built-in runtime, with a model picked (not Auto, which chooses per
 *   turn), outside a group chat (each member routes its own turns) and not
 *   on a Host that owns the member's credentials;
 * - a subscription provider serves the provider, and the account the send
 *   uses is known (`useEffectiveSubscriptionAccount`, the account switcher's
 *   answer) rather than a key saved with the provider;
 * - that account's newest reading is fresh, error-free, and has a window at
 *   `exceeded` that has not reset (`limitsExhaustion`).
 *
 * It never holds the send: another account or a key may still answer, and the
 * provider is the one to refuse. It says when the window reopens and offers
 * to pick another model.
 */

import { useMemo } from "react"
import { GaugeIcon } from "lucide-react"
import { useFormatter, useNow, useTranslations } from "next-intl"

import { usePersonAgents } from "@/hooks/chat/use-person-agents"
import { resolveEffectiveBuiltInModelSelection } from "@/lib/ai/app-default-model"
import {
  WELCOME_NOTICE_PRIORITY,
  type WelcomeNotice,
  type WelcomeNoticeEntry,
} from "@/lib/chat/welcome-notice"
import { useCharacter } from "@/lib/data-hooks/context"
import { useEffectiveSubscriptionAccount } from "@/lib/subscription/core/hooks"
import { limitsExhaustion } from "@/lib/subscription/limits/exhaustion"
import { useProviderLimits } from "@/lib/subscription/limits/hooks"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import {
  useComposerCharacterId,
  useNewChatDraftModelFields,
} from "@/stores/chat/new-chat-draft-store"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

/**
 * How often the clock is re-read while a reading has an exceeded window, so the
 * reset text counts down and the notice leaves when the window reopens or the
 * reading goes stale. Without one nothing can change until a new reading
 * arrives (a live query), so the pane is not re-rendered on a timer.
 */
const CLOCK_MS = 30_000

export interface WelcomeQuotaNoticeInput {
  /** Draw nothing (a pane that is not the welcome, or a conversation with history). */
  enabled: boolean
  /** The conversation, or `null` for the home welcome's draft. */
  session: ChatSession | null
  /**
   * The app defaults the route falls back to, read by the pane. Passed in so
   * this hook does not subscribe to the whole settings store.
   */
  appSettings: Pick<AppSettings, "defaultModel" | "defaultProvider" | "autoRouting"> | null
  /** The route belongs to a group chat, where each member routes its own turns. */
  room: boolean
  /** Opens this pane's model picker. */
  onSwitchModel: () => void
}

export function useWelcomeQuotaNotice({
  enabled,
  session,
  appSettings,
  room,
  onSwitchModel,
}: WelcomeQuotaNoticeInput): WelcomeNoticeEntry | null {
  const t = useTranslations("chat.welcomeNotice.quota")
  const format = useFormatter()

  const runtime = useRuntimeRefForSession(session?.id)
  const personAgents = usePersonAgents().agents
  const characterId = useComposerCharacterId(session)
  const character = useCharacter(characterId)
  const draftModel = useNewChatDraftModelFields()
  const selection = resolveEffectiveBuiltInModelSelection({
    session: session ?? draftModel,
    character,
    appSettings,
  })
  const providerId = selection.provider ?? "anthropic"

  const account = useEffectiveSubscriptionAccount({
    providerId,
    sessionAccountId: session?.accountId,
    characterAccountIdOverride: character?.accountIdOverride,
  })
  // Read for a placeholder key when there is no account: it matches no row.
  const { snapshot } = useProviderLimits(
    account.subscriptionProvider ?? "anthropic",
    account.effectiveAccountId ?? ""
  )
  const anyExceeded = Boolean(snapshot?.meters.some((meter) => meter.status === "exceeded"))
  const now = useNow(enabled && anyExceeded ? { updateInterval: CLOCK_MS } : undefined)

  const matched =
    enabled &&
    !room &&
    session?.kind !== "team" &&
    runtime.kind === "builtin" &&
    personAgents === null &&
    !selection.autoRequested &&
    // A character still loading has not named its provider or its pin yet.
    !(characterId && character === undefined) &&
    account.subscriptionProvider !== null &&
    account.effectiveAccountId !== undefined
  const exhaustion = matched ? limitsExhaustion(snapshot, now.getTime()) : null
  const exhausted = exhaustion !== null
  const resetAt = exhaustion?.resetAt

  const effective = account.accounts.find((entry) => entry.id === account.effectiveAccountId)
  const accountName =
    effective?.label?.trim() ||
    effective?.email?.trim() ||
    account.definition?.name ||
    account.subscriptionProvider ||
    ""
  const resetText = resetAt == null ? null : format.relativeTime(new Date(resetAt), now)

  return useMemo<WelcomeNoticeEntry | null>(() => {
    if (!exhausted) return null
    const notice: WelcomeNotice = {
      icon: GaugeIcon,
      title: t("title", { account: accountName }),
      description: resetText ? t("resets", { when: resetText }) : t("resetUnknown"),
      blocksSend: false,
      action: { kind: "run", label: t("switchModel"), onSelect: onSwitchModel },
    }
    return { id: "quota", priority: WELCOME_NOTICE_PRIORITY.quota, notice }
  }, [exhausted, accountName, resetText, t, onSwitchModel])
}
