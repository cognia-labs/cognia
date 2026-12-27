/**
 * Which providers this device is signed in to, asked once for the whole app.
 *
 * Settings say which providers have a key. A subscription account or an
 * Anthropic key in the system keyring is known only to the native host, so it
 * has to be asked for. Every reader shares one subscription to sign-in changes
 * and one round of questions.
 */

import {
  resolveProviderAvailability,
  type ProviderAvailability,
  type ProviderAvailabilityContext,
  type ProviderSignIns,
} from "@/lib/ai/model-options"
import { ccswitchApiKeyEnv } from "@/lib/ai/providers/ccswitch-relay-env"
import { hasApiKey, hasOauthBearer } from "@/lib/ai/providers/sidecar-credentials"
import { isHeadlessHost, isTauri } from "@/lib/platform/detect"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import {
  getSubscriptionProvider,
  listSubscriptionProviders,
} from "@/lib/subscription/core/provider-registry"
import { subscribeSubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { getActiveAccount } from "@/lib/subscription/core/transport"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"
import type { AppSettings } from "@cognia/agent-config-types"
import type { CustomProviderSettings } from "@cognia/provider-types/provider"

/** A browser or phone on its own holds no accounts, so there is nothing to ask. */
const NO_SIGN_INS: ProviderSignIns = { accounts: {}, complete: true, anthropicHost: false }
const NOT_ASKED: ProviderSignIns = { accounts: {}, anthropicHost: null }

const ANTHROPIC_HOST = "anthropic-host"

let answers: ProviderSignIns = NOT_ASKED
let customs: readonly CustomProviderSettings[] | undefined
/** Grows with every sign-in change, so an answer to an older question is dropped. */
let round = 0
/** Questions on their way, by account id or `ANTHROPIC_HOST`. */
const asking = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
let stopWatching: (() => void) | null = null

async function queryAccount(providerId: string): Promise<boolean | null> {
  try {
    return Boolean((await getActiveAccount(providerId)).activeAccountId)
  } catch {
    return null
  }
}

async function queryAnthropicHost(): Promise<boolean | null> {
  const [key, bearer] = await Promise.all([
    hasApiKey().catch(() => null),
    hasOauthBearer().catch(() => null),
  ])
  if (key || bearer) return true
  return key === false && bearer === false ? false : null
}

async function ask(questions: readonly string[]): Promise<void> {
  const asked = round
  const replies = await Promise.all(
    questions.map((question) =>
      question === ANTHROPIC_HOST ? queryAnthropicHost() : queryAccount(question)
    )
  )
  // A newer round asks everything again and answers for this one.
  if (asked !== round) return waitFor(questions)
  const accounts = { ...answers.accounts }
  let { anthropicHost } = answers
  questions.forEach((question, index) => {
    asking.delete(question)
    const reply = replies[index]
    if (question === ANTHROPIC_HOST) anthropicHost = reply
    // A failed query leaves no answer, and the next reader asks again.
    else if (reply === null) delete accounts[question]
    else accounts[question] = reply
  })
  answers = { accounts, anthropicHost }
  for (const listener of [...listeners]) listener()
}

/** Ask what is not already being asked, in one batch, and wait for all of it. */
async function waitFor(questions: readonly string[]): Promise<void> {
  const fresh = questions.filter((question) => !asking.has(question))
  if (fresh.length > 0) {
    const batch = ask(fresh)
    for (const question of fresh) asking.set(question, batch)
  }
  await Promise.all(questions.map((question) => asking.get(question)))
}

function canAsk(): boolean {
  return isTauri() || isHeadlessHost()
}

/** Whether this device learns of a new sign-in. A paired one runs on the accounts of its Host. */
export function seesSignIns(): boolean {
  return canAsk() || isStandaloneChatMode()
}

/** Answers known now. Reading them never asks. */
export function getProviderSignIns(): ProviderSignIns {
  if (canAsk()) return answers
  return seesSignIns() ? NO_SIGN_INS : NOT_ASKED
}

/**
 * Ask for every sign-in that has no answer yet. Resolves when the answers are
 * in; a question that fails stays unanswered.
 */
export async function ensureProviderSignIns(
  customProviders: readonly CustomProviderSettings[] | undefined
): Promise<ProviderSignIns> {
  if (!canAsk()) return getProviderSignIns()
  stopWatching ??= subscribeSubscriptionChanged(askEverythingAgain)
  customs = customProviders
  await waitFor(
    everyQuestion().filter((question) =>
      question === ANTHROPIC_HOST
        ? answers.anthropicHost === null
        : answers.accounts[question] === undefined
    )
  )
  return answers
}

function everyQuestion(): string[] {
  return [...listSubscriptionProviders(customs).map(({ id }) => id), ANTHROPIC_HOST]
}

/**
 * Registering or removing a subscription provider announces itself here too.
 * The previous answers stand until the new ones arrive.
 */
function askEverythingAgain(changed?: string): void {
  // A new or renewed account is no longer the one its provider refused.
  const { refused, forget } = useRefusedSignInStore.getState()
  for (const id of Object.keys(refused)) {
    if (!changed || getSubscriptionProvider(id, customs)?.id === changed) forget(id)
  }
  round += 1
  asking.clear()
  void waitFor(everyQuestion())
}

export function subscribeProviderSignIns(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The availability context for these settings with the answers known now. */
export function providerAvailabilityContext(
  settings: AppSettings | null | undefined
): ProviderAvailabilityContext {
  return {
    providerSettings: settings?.providerSettings,
    customProviders: settings?.customProviders,
    signIns: getProviderSignIns(),
    ccSwitchKeyed: ccswitchApiKeyEnv(settings) !== null,
  }
}

/** Whether `providerId` can run on this device, from the answers known now. */
export function getProviderAvailability(
  providerId: string,
  settings: AppSettings | null | undefined
): ProviderAvailability {
  return resolveProviderAvailability(providerId, providerAvailabilityContext(settings))
}

/** Test-only: forget every answer and stop listening. */
export function __resetProviderSignInsForTesting(): void {
  stopWatching?.()
  stopWatching = null
  answers = NOT_ASKED
  customs = undefined
  round += 1
  asking.clear()
  listeners.clear()
}
