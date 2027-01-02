import { expect, type Page } from "@playwright/test"
import { uuidv7 } from "@/lib/subscription/core/uuidv7"
import { waitForTestGlobals } from "./db-reset"

export async function clearOpenUrlCalls(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as Window & { __cogniaE2EOpenUrlCalls?: string[] }
    if (Array.isArray(w.__cogniaE2EOpenUrlCalls)) w.__cogniaE2EOpenUrlCalls.length = 0
  })
}

export async function readOpenUrlCalls(page: Page) {
  return await page.evaluate(() => {
    const w = window as Window & { __cogniaE2EOpenUrlCalls?: string[] }
    return (w.__cogniaE2EOpenUrlCalls ?? []).map((raw) => {
      const { origin, pathname, searchParams } = new URL(raw)
      return {
        origin,
        pathname,
        challengeMethod: searchParams.get("code_challenge_method"),
        hasChallenge: Boolean(searchParams.get("code_challenge")),
        hasState: Boolean(searchParams.get("state")),
      }
    })
  })
}

const fixtureEmails = {
  anthropic: [
    "mock-user@example.com",
    "e2e-first@example.com",
    "e2e-second@example.com",
    "e2e-remove@example.com",
    "e2e-preset@example.com",
  ],
  codex: ["e2e-codex@example.com"],
  opencode: [],
}
type SubscriptionProvider = keyof typeof fixtureEmails
type AccountRecord = {
  id: string
  label?: string
  email?: string
  createdAtMs: number
  variant: string
}

/** Use the existing bundled transport bridge; browser evaluate cannot resolve TS aliases. */
async function subscriptionCommand<T>(
  page: Page,
  command: string,
  params: Record<string, unknown>
): Promise<T> {
  await waitForTestGlobals(page)
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const bridge = window.__cogniaE2ECompanion
          return (await bridge?.runtime())?.accountId ?? null
        }),
      { message: "Subscription IPC needs an unlocked local account" }
    )
    .not.toBeNull()
  return await page.evaluate(
    async ({ method, args, emails }) => {
      const bridge = window.__cogniaE2ECompanion
      const runtime = await bridge?.runtime()
      if (!bridge || !runtime) throw new Error("Subscription transport bridge is not ready")
      if (
        runtime.accountId !== "acct_desktop_local_workspace" ||
        runtime.targetId !== "local-host"
      ) {
        throw new Error("Subscription fixtures require the local desktop workspace")
      }
      const result = await bridge.call(method, { ...args, localAccountId: runtime.accountId })
      // The active projection includes environment credentials. Never return
      // those to Playwright or its trace.
      if (method === "subscription_get_active") {
        return (result as { activeAccountId: string | null }).activeAccountId as T
      }
      if (method === "subscription_list_accounts") {
        return (result as AccountRecord[]).map(({ id, label, email, createdAtMs, variant }) => ({
          id,
          variant,
          createdAtMs,
          email: emails.includes(email ?? "") ? email : undefined,
          label: label === "e2e-opencode" ? label : undefined,
        })) as T
      }
      if (method === "subscription_list_presets") {
        return (result as Array<{ id: string; label: string }>).map(({ id, label }) => ({
          id,
          label: label === "E2E Bedrock" || label === "E2E OpenCode relay" ? label : undefined,
        })) as T
      }
      if (method === "subscription_get_preset") {
        if (!result) return null as T
        const { id, label, baseUrl } = result as { id: string; label: string; baseUrl: string }
        return { id, label, baseUrl } as T
      }
      if (method === "subscription_get_account_detail") {
        return ((result as { presetId?: string } | null)?.presetId ?? null) as T
      }
      return undefined as T
    },
    {
      method: command,
      args: params,
      emails: fixtureEmails[params.provider as SubscriptionProvider] as string[],
    }
  )
}

export async function listAccountsForProvider(
  page: Page,
  provider: SubscriptionProvider
): Promise<AccountRecord[]> {
  return await subscriptionCommand(page, "subscription_list_accounts", { provider })
}

export async function getActiveAccountId(
  page: Page,
  provider: "anthropic" | "codex" | "opencode"
): Promise<string | null> {
  return subscriptionCommand<string | null>(page, "subscription_get_active", { provider })
}

/** Seed synthetic credentials before navigation; the next mount reloads the native vault. */
export async function seedAnthropicAccount(
  page: Page,
  opts: {
    email: string
    label?: string
    mode?: "subscription" | "console"
    plan?: string
  }
): Promise<string> {
  const now = Date.now()
  const id = uuidv7(now)
  await subscriptionCommand(page, "subscription_save_account", {
    provider: "anthropic",
    account: {
      id,
      label: opts.label,
      credential: {
        provider: "anthropic",
        accessToken: `seeded-at-${id}`,
        refreshToken: `seeded-rt-${id}`,
        expiresAtMs: now + 8 * 3600 * 1000,
        mode: opts.mode ?? "subscription",
        email: opts.email,
        plan: opts.plan ?? "claude_pro",
        storedAtMs: now,
      },
      createdAtMs: now,
      lastUsedAtMs: now,
    },
  })
  return id
}

export async function setActiveAccountId(
  page: Page,
  provider: "anthropic" | "codex" | "opencode",
  accountId: string | null
): Promise<void> {
  await subscriptionCommand(page, "subscription_set_active", { provider, accountId })
}

export async function readProviderPreset(
  page: Page,
  provider: "anthropic" | "codex"
): Promise<{ id: string; label: string; baseUrl: string } | null> {
  return await subscriptionCommand(page, "subscription_get_preset", { provider })
}

/** Safe detail projection verifies binding without reading credential bytes. */
export async function readAccountPresetId(
  page: Page,
  provider: "anthropic" | "codex" | "opencode",
  accountId: string
): Promise<string | null> {
  return subscriptionCommand<string | null>(page, "subscription_get_account_detail", {
    provider,
    accountId,
  })
}

export async function prepareSubscriptionFixture(page: Page, provider: SubscriptionProvider) {
  const presets = () =>
    subscriptionCommand<Array<{ id: string; label: string }>>(page, "subscription_list_presets", {
      provider,
    })
  const accounts = () => listAccountsForProvider(page, provider)
  if ((await accounts()).length || (await presets()).length) {
    throw new Error(
      `Desktop E2E requires a disposable ${provider} vault. Existing records were left untouched.`
    )
  }
  const started = Date.now()
  return async () => {
    const created = await accounts()
    for (const account of created) {
      const known =
        provider === "opencode" ? account.label === "e2e-opencode" : Boolean(account.email)
      if (!known || !(account.createdAtMs >= started)) continue
      await subscriptionCommand(page, "subscription_delete_account", {
        provider,
        accountId: account.id,
        replacementAccountId: null,
        signOutRemotely: false,
      })
    }
    for (const preset of await presets()) {
      if (preset.label !== "E2E Bedrock" && preset.label !== "E2E OpenCode relay") continue
      await subscriptionCommand(page, "subscription_delete_preset", {
        provider,
        presetId: preset.id,
      })
    }
    if ((await accounts()).length || (await presets()).length) {
      throw new Error("Unknown native vault records were left untouched")
    }
  }
}
