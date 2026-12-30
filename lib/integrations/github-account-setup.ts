/** Headless account setup consumes a fixed encrypted reference, never a token-bearing RPC. */
import { z } from "zod"
import { isHeadlessHost } from "@/lib/platform/detect"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { listIntegrationAccounts } from "@/lib/db/integrations"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { GITHUB_INTEGRATION_ID, GITHUB_PAT_PROVIDER_ID, GITHUB_PLUGIN_ID } from "./github-account"
import { GITHUB_CREDENTIAL_NAMESPACE } from "@/lib/credentials/github-credential-claims"
import { connectGithubToken, GithubTokenError } from "./github-connection"
import { getRegisteredIntegration } from "./registry"

const login = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/)
const inputSchema = z.object({ operationId: z.string().uuid(), expectedLogin: login }).strict()
/** What the operator staged, or the receipt that replaced it. */
const stagingSchema = z.object({
  accountLabel: login,
  token: z.string().min(1).optional(),
  /** Whose repositories a fine-grained token covers. A person can state it later. */
  owner: login.optional(),
  accountId: z.string().min(1).optional(),
})
const active = new Map<string, Promise<SetupResult>>()
interface SetupResult {
  accountId: string
  login: string
  health: string
}

async function connect(input: z.infer<typeof inputSchema>): Promise<SetupResult> {
  const integration = getRegisteredIntegration(GITHUB_PLUGIN_ID, GITHUB_INTEGRATION_ID)
  if (
    !integration?.definition.authStrategies.some(
      (strategy) => strategy.providerId === GITHUB_PAT_PROVIDER_ID
    ) ||
    getProvider(GITHUB_PAT_PROVIDER_ID)?.pluginId !== null
  )
    throw new Error("GitHub host integration is not ready")
  const store = createKeyringStore(GITHUB_CREDENTIAL_NAMESPACE)
  const key = `setup:${input.operationId}`
  const raw = await store.load(key)
  if (!raw) throw new Error("GitHub setup credential reference is unavailable")
  const staging = stagingSchema.parse(JSON.parse(raw))
  if (staging.accountLabel.toLowerCase() !== input.expectedLogin.toLowerCase())
    throw new Error("GitHub setup account does not match the requested login")

  // A repeated call answers from the receipt; the token is asked about once.
  if (staging.accountId) {
    const account = (await listIntegrationAccounts(GITHUB_PLUGIN_ID, GITHUB_INTEGRATION_ID)).find(
      (candidate) => candidate.id === staging.accountId
    )
    if (!account?.connectionId) throw new Error("GitHub setup account was removed or replaced")
    return { accountId: account.id, login: account.label, health: account.health }
  }
  if (!staging.token) throw new Error("GitHub setup credential is unavailable")
  try {
    const { account, login } = await connectGithubToken({
      token: staging.token,
      expectedLogin: input.expectedLogin,
      reach: staging.owner ? { kind: "owner", owner: staging.owner } : { kind: "unknown" },
    })
    // The token now belongs only to the connection.
    await store.save(
      key,
      JSON.stringify({ accountLabel: staging.accountLabel, accountId: account.id })
    )
    return { accountId: account.id, login, health: account.health }
  } catch (error) {
    // GitHub locks a user out after repeated refusals, so a refused token is not kept to try again.
    if (error instanceof GithubTokenError && error.problem === "refused") await store.delete(key)
    throw error
  }
}

export async function connectGithubAccountFromSecret(raw: unknown): Promise<SetupResult> {
  if (!isHeadlessHost())
    throw new Error("GitHub credential setup requires the owning Headless host")
  const input = inputSchema.parse(raw)
  // Serialize setup operations across identities too: one host owns the account mutation.
  const previous = active.get("host")
  const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() =>
    connect(input)
  )
  active.set("host", result)
  try {
    return await result
  } catch {
    // Provider/network errors may include request data. Never relay them to callers or audit logs.
    throw new Error(
      "GitHub account setup failed; verify the encrypted credential, expected login, and host integration readiness"
    )
  } finally {
    if (active.get("host") === result) active.delete("host")
  }
}
