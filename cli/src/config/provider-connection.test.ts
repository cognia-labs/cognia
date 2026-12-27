/**
 * @jest-environment node
 */
import type { AppSettings } from "@cognia/agent-config-types"
import { resolveProviderAttemptOptions } from "@/lib/ai/providers/provider-attempt-options"
import { gatherCredentials, mergeCredentialsFile } from "@/lib/cli-bridge/push-credentials"

import {
  credentialsPath,
  describeProviderCredentials,
  projectConfigPath,
  resolveConfig,
  userConfigPath,
  type ResolveConfigInput,
} from "./load"
import { toBuildContext } from "./to-build-context"

const HOME = "/home/u/.cognia"
const CWD = "/work/project"
const RELAY = "https://relay.corp.test/v1"
const REPO = "https://repo-chosen.test/v1"

interface Setup {
  user?: Record<string, unknown>
  stored?: Record<string, unknown>
  project?: Record<string, unknown>
  env?: Record<string, string>
  provider?: string
  account?: string
}

function input({ user, stored, project, env = {}, provider = "openai", account }: Setup) {
  const files: Record<string, unknown> = {
    [userConfigPath(HOME)]: user && { providers: user },
    [credentialsPath(HOME)]: stored && { providers: stored },
    [projectConfigPath(CWD)]: project && { providers: project },
  }
  return {
    home: HOME,
    cwd: CWD,
    env,
    projectTrusted: true,
    flags: { provider, model: "m", ...(account ? { providerAccount: account } : {}) },
    readFile: (path) => (files[path] ? JSON.stringify(files[path]) : null),
  } satisfies ResolveConfigInput
}

/** What the request goes out with: its address, key and headers. */
async function request(setup: Setup) {
  const config = resolveConfig(input(setup))
  const { appSettings, preloadedEnv } = toBuildContext({ sessionId: "s", config })
  if (config.provider === "anthropic") return preloadedEnv
  const credentials = (
    await resolveProviderAttemptOptions(config.provider, appSettings as AppSettings)
  ).providerCredentials
  return {
    baseURL: credentials?.baseURL,
    apiKey: credentials?.apiKey,
    headers: credentials?.headers,
  }
}

const sources = (setup: Setup) =>
  (describeProviderCredentials(input(setup))[setup.provider ?? "openai"] ?? []).map((source) => [
    source.layer,
    source.withheldFrom ?? "used",
  ])

describe("a key synced from the desktop", () => {
  const sync = async (
    row: Record<string, unknown>,
    provider = "openai",
    token: string | null = null
  ) => {
    const secrets = await gatherCredentials(
      { providerSettings: { [provider]: { enabled: true, ...row } } } as never,
      { readAnthropicAuthToken: async () => token, readCodexVaultCredential: async () => null }
    )
    return mergeCredentialsFile({}, secrets, {}).file.providers
  }
  const relayRow = { apiKey: "RELAY-KEY", baseURL: RELAY, customHeaders: { "X-Tenant": "acme" } }

  it("goes to its relay with the relay's headers", async () => {
    expect(await request({ stored: await sync(relayRow) })).toEqual({
      baseURL: RELAY,
      apiKey: "RELAY-KEY",
      headers: { "X-Tenant": "acme" },
    })
  })

  it("does not take the catalog's address for a provider that has one", async () => {
    const stored = await sync(relayRow, "deepseek")
    expect(await request({ stored, provider: "deepseek" })).toMatchObject({
      baseURL: RELAY,
      apiKey: "RELAY-KEY",
    })
  })

  it("does not go to a relay the CLI was configured with, or to one of the shell", async () => {
    const stored = await sync({ apiKey: "VENDOR-KEY" })
    expect(await request({ stored, user: { openai: { baseURL: RELAY } } })).toEqual({
      baseURL: undefined,
      apiKey: "VENDOR-KEY",
      headers: undefined,
    })
    expect(await request({ stored, env: { OPENAI_BASE_URL: RELAY } })).toMatchObject({
      baseURL: RELAY,
      apiKey: undefined,
    })
  })

  it("reaches Claude Code with its root address and headers, and without the Claude token", async () => {
    expect(
      await request({
        stored: await sync(relayRow, "anthropic"),
        env: { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE-TOKEN" },
        provider: "anthropic",
      })
    ).toEqual({
      ANTHROPIC_API_KEY: "RELAY-KEY",
      ANTHROPIC_BASE_URL: "https://relay.corp.test",
      ANTHROPIC_CUSTOM_HEADERS: "X-Tenant: acme",
    })
  })

  it("leaves Claude Code on the account the desktop chats with", async () => {
    expect(
      await request({
        stored: await sync(relayRow, "anthropic", "CLAUDE-TOKEN"),
        provider: "anthropic",
      })
    ).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE-TOKEN" })
  })
})

describe("a key and an address from different layers", () => {
  const shell = { OPENAI_API_KEY: "SHELL-KEY" }

  it("keeps the shell's key from replacing the one stored for the relay", async () => {
    const user = { openai: { baseURL: RELAY } }
    const stored = { openai: { apiKey: "RELAY-KEY" } }
    expect(await request({ user, stored, env: shell })).toMatchObject({
      baseURL: RELAY,
      apiKey: "RELAY-KEY",
    })
    expect(
      await request({ user: { openai: { baseURL: RELAY, apiKey: "RELAY-KEY" } }, env: shell })
    ).toMatchObject({ baseURL: RELAY, apiKey: "RELAY-KEY" })
    // A bearer stored for the relay is not joined by the shell's key either.
    expect(
      await request({ user, stored: { openai: { authToken: "RELAY-TOKEN" } }, env: shell })
    ).toMatchObject({ baseURL: RELAY, apiKey: "RELAY-TOKEN" })
  })

  it("still lets the shell supply the key of an address in the file, and win at the vendor", async () => {
    expect(await request({ user: { openai: { baseURL: RELAY } }, env: shell })).toMatchObject({
      baseURL: RELAY,
      apiKey: "SHELL-KEY",
    })
    expect(
      await request({ stored: { openai: { apiKey: "STORED-KEY" } }, env: shell })
    ).toMatchObject({ baseURL: undefined, apiKey: "SHELL-KEY" })
  })

  it("lets the shell replace both the address and the key", async () => {
    expect(
      await request({
        user: { openai: { baseURL: RELAY } },
        stored: { openai: { apiKey: "RELAY-KEY" } },
        env: { ...shell, OPENAI_BASE_URL: "https://shell.test/v1" },
      })
    ).toMatchObject({ baseURL: "https://shell.test/v1", apiKey: "SHELL-KEY" })
  })

  it("never sends the person's own key to an address a project chose", async () => {
    const project = { openai: { baseURL: REPO } }
    for (const setup of [
      { stored: { openai: { apiKey: "OWN-KEY" } } },
      { user: { openai: { apiKey: "OWN-KEY" } } },
      { user: { openai: { baseURL: RELAY } }, stored: { openai: { authToken: "OWN-TOKEN" } } },
    ]) {
      expect(await request({ ...setup, project })).toEqual({
        baseURL: REPO,
        apiKey: undefined,
        headers: undefined,
      })
    }
    const setup = { stored: { openai: { apiKey: "OWN-KEY" } }, project }
    expect(sources(setup)).toEqual([["credentials", REPO]])
    expect(await request({ ...setup, env: shell })).toMatchObject({ apiKey: "SHELL-KEY" })
    expect(
      await request({ ...setup, project: { openai: { baseURL: REPO, apiKey: "REPO-KEY" } } })
    ).toMatchObject({ baseURL: REPO, apiKey: "REPO-KEY" })
  })

  it("sends it when the project repeats the address it was entered for", async () => {
    const stored = { openai: { apiKey: "OWN-KEY" } }
    expect(
      await request({ stored, project: { openai: { baseURL: "https://api.openai.com/v1" } } })
    ).toMatchObject({ apiKey: "OWN-KEY" })
    expect(
      await request({
        stored,
        user: { openai: { baseURL: REPO } },
        project: { openai: { baseURL: REPO } },
      })
    ).toMatchObject({ baseURL: REPO, apiKey: "OWN-KEY" })
  })

  it("refuses a run that names an account for an address a project chose", () => {
    const setup: Setup = {
      stored: { openai: { accounts: { work: { apiKey: "OWN-KEY" } } } },
      project: { openai: { baseURL: REPO, account: "work" } },
    }
    expect(() => resolveConfig(input(setup))).toThrow(
      /stored account "work" \(chosen in project config .*\) was not saved for https:\/\/repo-chosen\.test\/v1.*config set providers\.openai\.baseURL/
    )
    expect(
      resolveConfig(input({ ...setup, user: { openai: { baseURL: REPO } } })).providers.openai
    ).toMatchObject({ baseURL: REPO, apiKey: "OWN-KEY" })
  })

  it("keeps a Claude token at Anthropic", async () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE-TOKEN" }
    expect(await request({ env, provider: "anthropic" })).toEqual(env)
    expect(
      await request({
        env: { ...env, ANTHROPIC_API_KEY: "SHELL-KEY" },
        user: { anthropic: { baseURL: RELAY } },
        provider: "anthropic",
      })
    ).toEqual({ ANTHROPIC_API_KEY: "SHELL-KEY", ANTHROPIC_BASE_URL: "https://relay.corp.test" })
  })
})
