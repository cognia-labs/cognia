"use client"

// Reactive credential presence for a selected provider/account. An omitted
// target asks whether Claude Code has anything to sign in with, which is what
// onboarding needs.
//
// The settings decide most of it. What only the native host knows comes from
// the answers the whole app shares (`lib/ai/provider-availability.ts`), so a
// badge in every pane costs no question of its own. Only a named account, and
// the plan of an Anthropic one, are asked for here.
//
// `keyOk` is `true` when EITHER a direct Anthropic API key OR a subscription
// OAuth bearer is present (ADR-0025). `plan` carries the selected Anthropic
// subscription tier ("pro" | "max" | "team" | "console" | …).

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"

import type { AppSettings } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import { getAccountDetail, getActiveAccount } from "@/lib/subscription/core/transport"
import { subscribeSubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { resolveStandaloneProvider } from "@/lib/ai/chat/resolve-standalone-provider"
import {
  ensureProviderSignIns,
  getProviderSignIns,
  providerAvailabilityContext,
  subscribeProviderSignIns,
} from "@/lib/ai/provider-availability"
import { resolveDerivedDefault, resolveProviderAvailability } from "@/lib/ai/model-options"
import { useAccountStore } from "@/stores/account/account-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { resolveAccountId } from "@/lib/ai/agent/execution/account-environment"
import {
  remoteHostKeyedProviders,
  subscribeRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"

export interface CredentialTarget {
  /** Null: credentials belong to an Agent/Host that this client cannot probe. */
  providerId?: string | null
  providerAccountId?: string | null
  /** Gateway tickets cannot reuse the desktop's Anthropic OAuth bearer. */
  gateway?: boolean
}

export interface CredentialStatus {
  /** `null` until the first answer; then `true` if any credential is configured. */
  keyOk: boolean | null
  /** Tier of the selected Anthropic subscription. Null without a target. */
  plan: string | null
}

/** What is left to ask once the settings have been read. */
type CredentialQuestion =
  | { kind: "settled"; keyOk: boolean | null }
  /** Does the host hold an Anthropic key or login? */
  | { kind: "host" }
  /** Does this account still exist? */
  | { kind: "account"; provider: string; accountId: string }
  /** Is any account of this provider active, or else `host`? */
  | { kind: "active"; provider: string; orHost: boolean }

const UNKNOWN: CredentialStatus = { keyOk: null, plan: null }
const settled = (keyOk: boolean | null): CredentialQuestion => ({ kind: "settled", keyOk })

function credentialQuestion(
  { providerId, providerAccountId, gateway }: CredentialTarget,
  settings: AppSettings | null | undefined,
  remoteKeys: ReadonlySet<string>
): CredentialQuestion {
  if (providerId === null) return settled(null)
  const context = { ...providerAvailabilityContext(settings), hostKeyed: remoteKeys }
  // Standalone (BYOK): the keys are in the local settings, and there is no host
  // or subscription tier to ask about.
  const standalone = isStandaloneChatMode()
  if (providerId === undefined) {
    return standalone ? settled(resolveDerivedDefault(context).anyReady) : { kind: "host" }
  }
  if (!settings) return settled(null)
  // A gateway ticket has no use for the CC Switch key of this device's Claude Code.
  const { status, reason } = resolveProviderAvailability(providerId, {
    ...context,
    ...(gateway ? { ccSwitchKeyed: false } : {}),
  })
  /** Ready by a key, or because it needs none: no account is involved. */
  const direct = status === "ready" && reason !== "subscription_account"
  if (standalone) {
    // A login that only a native host can read does not serve this device.
    return settled(direct && resolveStandaloneProvider(settings, providerId).kind === "resolved")
  }

  const definition = getSubscriptionProvider(providerId, settings.customProviders)
  const selectedAccount =
    providerAccountId ??
    (gateway
      ? settings.defaultAccountIds?.[definition?.id ?? providerId]
      : resolveAccountId(providerId, null, null, settings))
  const accountAllowed = definition && (!gateway || definition.authMode !== "anthropic-oauth")
  // A gateway with no account pin prefers a manual key over account defaults.
  if (gateway && providerAccountId === undefined && direct) return settled(true)
  // Provider switches retain the provider login; non-subscription providers do not consume it.
  if (definition && selectedAccount && !(gateway && providerAccountId === null)) {
    return accountAllowed
      ? { kind: "account", provider: definition.id, accountId: selectedAccount }
      : settled(false)
  }
  if (direct) return settled(true)
  const orHost = providerId === "anthropic" && !gateway
  if (accountAllowed && !(gateway && providerAccountId === null)) {
    return { kind: "active", provider: definition.id, orHost }
  }
  return orHost ? { kind: "host" } : settled(false)
}

/** The account a question names, or the active one. */
async function readAccount(provider: string, accountId?: string) {
  const id = accountId ?? (await getActiveAccount(provider)).activeAccountId
  return id ? getAccountDetail(provider, id) : null
}

export function useCredentialStatus(target: CredentialTarget = {}): CredentialStatus {
  const remoteKeys = useSyncExternalStore(
    subscribeRemoteHostKeyedProviders,
    remoteHostKeyedProviders,
    remoteHostKeyedProviders
  )
  const signIns = useSyncExternalStore(
    subscribeProviderSignIns,
    getProviderSignIns,
    getProviderSignIns
  )
  // Another local profile has other accounts under the same names.
  const unlockedAccountId = useAccountStore((s) => s.unlockedAccountId)
  // Text, so that a settings write which leaves the question alone asks nothing.
  const questionText = useSettingsStore((s) =>
    JSON.stringify(credentialQuestion(target, s.settings, remoteKeys))
  )
  const question = useMemo(() => JSON.parse(questionText) as CredentialQuestion, [questionText])

  const asksSignIns = question.kind === "host" || question.kind === "active"
  useEffect(() => {
    if (!asksSignIns) return
    void ensureProviderSignIns(useSettingsStore.getState().settings?.customProviders)
  }, [asksSignIns, questionText, unlockedAccountId])

  const signedIn = question.kind === "active" ? signIns.accounts[question.provider] : undefined
  // The plan is the one thing the shared answer does not carry.
  const asksAccount =
    question.kind === "account" || (question.kind === "active" && question.orHost && signedIn)
  const [account, setAccount] = useState<(CredentialStatus & { question: string }) | null>(null)
  useEffect(() => {
    if (!asksAccount) return
    const asked = JSON.parse(questionText) as Extract<CredentialQuestion, { provider: string }>
    let revision = 0
    const ask = () => {
      const request = ++revision
      void readAccount(asked.provider, asked.kind === "account" ? asked.accountId : undefined)
        .then((found) => ({
          keyOk: Boolean(found),
          plan: asked.provider === "anthropic" ? (found?.plan ?? null) : null,
        }))
        .catch((err: unknown) => {
          // No local account unlocked yet, or the vault read failed: unknown,
          // rather than an error in the header.
          loggers.chat.warn("selected account read failed", {
            err: err instanceof Error ? err.message : String(err),
          })
          return UNKNOWN
        })
        .then((answer) => {
          if (request === revision) setAccount({ ...answer, question: questionText })
        })
    }
    ask()
    const unsubscribe = subscribeSubscriptionChanged(ask)
    return () => {
      revision += 1
      unsubscribe()
    }
  }, [asksAccount, questionText, unlockedAccountId])

  const known = account?.question === questionText ? account : UNKNOWN
  switch (question.kind) {
    case "settled":
      return { keyOk: question.keyOk, plan: null }
    case "host":
      return { keyOk: signIns.anthropicHost, plan: null }
    case "account":
      return { keyOk: known.keyOk, plan: known.plan }
    case "active":
      if (signedIn) return { keyOk: true, plan: known.plan }
      if (signedIn === undefined) return UNKNOWN
      return { keyOk: question.orHost ? signIns.anthropicHost : false, plan: null }
  }
}
