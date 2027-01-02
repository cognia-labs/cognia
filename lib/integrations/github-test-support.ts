/**
 * A Host with GitHub sign-in for tests: the real database and connection
 * manager, secrets in memory, and a GitHub that answers from a script.
 */
import { generateKeyPairSync } from "node:crypto"
import type {
  IntegrationActionHandler,
  IntegrationActionDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  registerExternalCapabilities,
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "@/lib/external-services/catalog"
import type { AuthConnectionKey, AuthConnectionRow } from "@/lib/db/auth-connections"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { setHostAuthBackend, type HostAuthBackend } from "@/lib/plugin/auth/connection-credentials"
import { groupIntegrationAccounts, type IntegrationAccountGroup } from "./account-groups"
import { githubAppClientId } from "./github-account"
import { connectGithubApp, type ConnectGithubAppInput } from "./github-app"
import { __resetGithubAppClockForTesting, type GithubPermissions } from "./github-app-client"
import { __resetGithubAppTokensForTesting } from "./github-app-tokens"
import {
  registerGithubIntegrationAuthProviders,
  type GithubIntegrationAuthDependencies,
} from "./github-auth"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"

export interface ScriptedAnswer {
  status?: number
  body?: unknown
  headers?: Record<string, string>
  /** The request never reaches GitHub. */
  offline?: boolean
}

export interface SeenRequest {
  url: string
  method: string
  token: string | undefined
  body?: unknown
}

/** Answers by token for `/user`, and by `answer` for everything else. */
export function scriptedGithub(users: Record<string, ScriptedAnswer>) {
  const requests: SeenRequest[] = []
  const state = {
    requests,
    users,
    answer: (_request: SeenRequest): ScriptedAnswer => ({ body: {} }),
    fetch: async (
      url: string | URL,
      init: { method?: string; headers?: HeadersInit } = {}
    ): Promise<Response> => {
      const token = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "")
      const request = { url: String(url), method: init.method ?? "GET", token }
      requests.push(request)
      const answer = /\/user$/.test(new URL(request.url).pathname)
        ? (state.users[token ?? ""] ?? { status: 401, body: { message: "Bad credentials" } })
        : state.answer(request)
      if (answer.offline) throw new TypeError("Failed to fetch")
      return new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status ?? 200,
        headers: { "content-type": "application/json", ...answer.headers },
      })
    },
  }
  return state
}

const appKeys = new Map<string, string>()
/** A private key of its own for each name, in the form GitHub hands it out or in PKCS#8. */
export function appKey(name = "app", type: "pkcs1" | "pkcs8" = "pkcs8"): string {
  const id = `${name} ${type}`
  if (!appKeys.has(id)) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 })
    for (const form of ["pkcs1", "pkcs8"] as const)
      appKeys.set(`${name} ${form}`, String(privateKey.export({ type: form, format: "pem" })))
  }
  return appKeys.get(id)!
}

export interface ScriptedInstallation {
  owner: string
  permissions?: GithubPermissions
  suspended?: boolean
  /** The repositories it was given; every one of the owner's when absent. */
  repositories?: string[]
}

export interface IssuedAppToken {
  token: string
  installationId: string
  repositories?: string[]
  permissions?: Record<string, string>
}

/** A GitHub that knows one App, and hands out tokens the way the real one does. */
export function scriptedGithubApp(installations: Record<string, ScriptedInstallation>) {
  const state = {
    installations,
    /** What was asked as the App itself. */
    appRequests: [] as SeenRequest[],
    /** What was asked with an installation's token. */
    requests: [] as SeenRequest[],
    issued: [] as IssuedAppToken[],
    /** Answers instead of the App's own part of GitHub. */
    asApp: (_request: SeenRequest): ScriptedAnswer | undefined => undefined,
    answer: (_request: SeenRequest): ScriptedAnswer => ({ body: {} }),
    /** What the token a request came with may do. */
    tokenOf: (request: SeenRequest) => state.issued.find(({ token }) => token === request.token),
    fetch: async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
      const token = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "")
      const request: SeenRequest = {
        url: String(url),
        method: init.method ?? "GET",
        token,
        ...(init.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
      }
      const isApp = /^(?:\/api\/v3)?\/app(?:\/|$)/.test(new URL(request.url).pathname)
      ;(isApp ? state.appRequests : state.requests).push(request)
      const answer = isApp
        ? (state.asApp(request) ?? answerAsApp(state, request))
        : state.answer(request)
      if (answer.offline) throw new TypeError("Failed to fetch")
      return new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status ?? 200,
        headers: { "content-type": "application/json", ...answer.headers },
      })
    },
  }
  return state
}

const LEVEL = ["read", "write", "admin"]

function answerAsApp(
  { installations, issued }: ReturnType<typeof scriptedGithubApp>,
  { url, body }: SeenRequest
): ScriptedAnswer {
  const described = (id: string) => {
    const { owner, permissions = {}, suspended } = installations[id]
    return {
      id: Number(id),
      account: { login: owner },
      permissions: { metadata: "read", ...permissions },
      suspended_at: suspended ? "2026-12-01T00:00:00Z" : null,
    }
  }
  const { pathname } = new URL(url)
  if (pathname.endsWith("/app/installations"))
    return { body: Object.keys(installations).map(described) }
  const [, id, action] = /\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(pathname) ?? []
  if (!id) return { status: 404, body: { message: "Not Found" } }
  if (!installations[id]) return { status: 404, body: { message: "Not Found" } }
  if (!action) return { body: described(id) }
  if (installations[id].suspended)
    return { status: 403, body: { message: "This installation has been suspended" } }
  const { repositories, permissions } = (body ?? {}) as Partial<IssuedAppToken>
  const has: GithubPermissions = described(id).permissions
  const given = installations[id].repositories
  if (
    Object.entries(permissions ?? {}).some(
      ([name, level]) => LEVEL.indexOf(has[name] ?? "") < LEVEL.indexOf(level)
    ) ||
    (given && repositories?.some((name) => !given.includes(name)))
  )
    return { status: 422, body: { message: "Validation Failed" } }
  const token = `ghs_${issued.length + 1}`
  issued.push({ token, installationId: id, repositories, permissions })
  return {
    status: 201,
    body: { token, expires_at: new Date(Date.now() + 60 * 60_000).toISOString() },
  }
}

export const githubUser = (
  id: number,
  login: string,
  headers?: Record<string, string>
): ScriptedAnswer => ({ body: { id, login }, ...(headers ? { headers } : {}) })

/** A token GitHub's prefixes call fine-grained or classic. */
export const fineGrained = (name: string) => `github_pat_${name.padEnd(24, "0")}`
export const classic = (name: string) => `ghp_${name.padEnd(24, "0")}`

const noSetup = async () => {}

/**
 * One for the whole test file: the connection manager lives as long as the
 * database and keeps the store it was made with.
 */
const stores = new Map<string, Map<string, string>>()

export function installGithubHost(deps: Omit<GithubIntegrationAuthDependencies, "store"> = {}) {
  __resetGithubAppTokensForTesting()
  __resetGithubAppClockForTesting()
  for (const secrets of stores.values()) secrets.clear()
  const secretsOf = (namespace: string) => {
    const known = stores.get(namespace) ?? new Map<string, string>()
    stores.set(namespace, known)
    return known
  }
  const storeFor = (namespace: string) => {
    const secrets = secretsOf(namespace)
    return {
      load: async (key: string) => secrets.get(key) ?? null,
      save: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
      isPersistent: () => true,
    }
  }
  const held = new Map<string, Promise<unknown>>()
  const lock = (async (name: string, task: (assertHeld: () => void) => Promise<unknown>) => {
    const turn = (held.get(name) ?? Promise.resolve()).catch(noSetup).then(() => task(() => {}))
    held.set(name, turn)
    return turn
  }) as HostAuthBackend["lock"]
  setHostAuthBackend({ storeFor, lock })
  const dispose = registerGithubIntegrationAuthProviders({
    ...deps,
    store: storeFor("integration-github-credentials"),
  })
  return {
    /** Credentials of accounts from before connections, by their name there. */
    stored: secretsOf("integration-github-credentials"),
    everySecret: () => [...stores.values()].flatMap((secrets) => [...secrets.values()]).join("\n"),
    dispose: () => {
      dispose()
      setHostAuthBackend(null)
      uninstallGithubPlugin()
    },
  }
}

type Risk = "read" | "write" | "destructive"
const action = (id: string, risk: Risk): IntegrationActionDef => ({
  id,
  label: id,
  handler: id,
  risk,
  idempotency: "supported",
  operationId: `github.${id}`,
  inputSchema: { type: "object" },
})

export interface GithubPluginOptions {
  /** What a later version of the plugin can read besides. */
  extraReads?: string[]
  /** Writes that name their repository in `repoFullName`, as the plugin's own do. */
  repositoryWrites?: string[]
  handlers?: Record<string, IntegrationActionHandler>
}

/** The parts of the GitHub plugin the Host needs: its actions and its service. */
export function installGithubPlugin(options: GithubPluginOptions = {}): void {
  uninstallGithubPlugin()
  const actions = [
    action("getIssue", "read"),
    ...(options.extraReads ?? []).map((id) => action(id, "read")),
    ...(options.repositoryWrites?.includes("createIssue") ? [] : [action("createIssue", "write")]),
    action("mergePr", "destructive"),
    ...(options.repositoryWrites ?? []).map((id) => ({
      ...action(id, "write"),
      scopeSelectors: [{ kind: "repository" as const, jsonPointer: "/repoFullName" }],
    })),
  ]
  registerIntegrationDefinitions({
    pluginId: "github-delivery",
    definitions: [
      {
        id: "github",
        label: "GitHub",
        allowedOrigins: ["https://api.github.com"],
        authStrategies: [
          {
            id: "github-app",
            type: "app",
            label: "App",
            providerId: "github-app",
            scopes: ["contents:write", "issues:write", "metadata:read"],
          },
          { id: "pat", type: "personal-access-token", label: "Token", providerId: "github-pat" },
        ],
        resourceKinds: [],
        eventTypes: [],
        actions,
      },
    ],
    handlers: Object.fromEntries(
      actions.map(({ id }) => [
        `github:${id}`,
        options.handlers?.[id] ?? (async () => ({ handled: id })),
      ])
    ),
  })
  registerExternalServices("github-delivery", [
    {
      id: "github",
      label: "GitHub",
      fallbackPolicy: "never",
      providers: [
        {
          id: "api",
          kind: "integration",
          contributionId: "github",
          priority: 100,
          surfaces: ["chat", "workflow"],
        },
      ],
    },
  ])
  registerExternalCapabilities(
    "github-delivery",
    "github",
    "api",
    actions.map((entry) => ({
      pluginId: "github-delivery",
      serviceId: "github",
      providerId: "api",
      capabilityId: entry.id,
      operationId: entry.operationId,
      kind: "action" as const,
      risk: entry.risk,
      surfaces: ["chat" as const, "workflow" as const],
    }))
  )
}

export function uninstallGithubPlugin(): void {
  __resetIntegrationRegistryForTesting()
  unregisterExternalServicesByPlugin("github-delivery")
}

/** Connects one installation the way a person does; `github` answers for it. */
export async function connectScriptedApp(
  github: Pick<ReturnType<typeof scriptedGithubApp>, "fetch">,
  input: Partial<ConnectGithubAppInput> = {},
  now?: () => number
): Promise<IntegrationAccountRow> {
  const { account } = await connectGithubApp(
    {
      pluginId: "github-delivery",
      integrationId: "github",
      appId: 7,
      installationId: "42",
      privateKey: appKey(),
      host: GITHUB_DOT_COM,
      ...input,
    },
    { fetch: github.fetch, ...(now ? { now } : {}) }
  )
  return account
}

/** A stored account as the pages read it, without a database. */
export const accountRow = (
  id: string,
  patch: Partial<IntegrationAccountRow> = {}
): IntegrationAccountRow =>
  ({
    id,
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: id,
    remoteAccountId: "1",
    label: id,
    enabled: true,
    health: "healthy",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...patch,
  }) as IntegrationAccountRow

export const tokenRow = (
  id: string,
  reach: AuthConnectionKey["reach"],
  patch: Partial<AuthConnectionKey> = {}
): AuthConnectionKey => ({
  id,
  reach,
  status: "valid",
  revision: 1,
  addedAt: 1,
  checkedAt: 1,
  ...patch,
})

export const connectionRow = (
  id: string,
  keys: AuthConnectionKey[] | undefined,
  patch: Partial<AuthConnectionRow> = {}
) =>
  ({
    id,
    providerId: "github-pat",
    issuer: "https://github.com",
    principalId: "42",
    accountLabel: "octo",
    keys,
    ...patch,
  }) as unknown as AuthConnectionRow

/** One GitHub person with these tokens, the way the page groups the stored rows. */
export function personWith(
  keys: AuthConnectionKey[],
  {
    account,
    connection,
  }: { account?: Partial<IntegrationAccountRow>; connection?: Partial<AuthConnectionRow> } = {}
): IntegrationAccountGroup {
  return groupIntegrationAccounts(
    [accountRow("a1", { label: "octo", connectionId: "c1", ...account })],
    [connectionRow("c1", keys, connection)]
  )[0]
}

/** One installation of a GitHub App, the way the page groups the stored row. */
export function appWith({
  key,
  account,
  connection,
}: {
  key?: Partial<AuthConnectionKey>
  account?: Partial<IntegrationAccountRow>
  connection?: Partial<AuthConnectionRow>
} = {}): IntegrationAccountGroup {
  return personWith([tokenRow("k1", { kind: "all" }, { format: "app-key", ...key })], {
    account: { label: "acme", providerId: "github-app", remoteAccountId: "42", ...account },
    connection: {
      providerId: "github-app",
      clientId: githubAppClientId(7),
      principalKind: "service",
      accountLabel: "acme",
      ...connection,
    },
  })
}
