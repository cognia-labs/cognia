/**
 * A Host with GitHub sign-in for tests: the real database and connection
 * manager, secrets in memory, and a GitHub that answers from a script.
 */
import type {
  IntegrationActionHandler,
  IntegrationActionDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  registerExternalCapabilities,
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "@/lib/external-services/catalog"
import { setHostAuthBackend, type HostAuthBackend } from "@/lib/plugin/auth/connection-credentials"
import { registerGithubIntegrationAuthProviders } from "./github-auth"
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

export const githubUser = (
  id: number,
  login: string,
  headers?: Record<string, string>
): ScriptedAnswer => ({ body: { id, login }, ...(headers ? { headers } : {}) })

/** A token GitHub's prefixes call fine-grained or classic. */
export const fineGrained = (name: string) => `github_pat_${name.padEnd(24, "0")}`
export const classic = (name: string) => `ghp_${name.padEnd(24, "0")}`

const noSetup = async () => {}

export function installGithubHost() {
  const stores = new Map<string, Map<string, string>>()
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
    store: storeFor("integration-github-credentials"),
  })
  return {
    /** Tokens of accounts from before connections, by key. */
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
  handlers?: Record<string, IntegrationActionHandler>
}

/** The parts of the GitHub plugin the Host needs: its actions and its service. */
export function installGithubPlugin(options: GithubPluginOptions = {}): void {
  uninstallGithubPlugin()
  const actions = [
    action("getIssue", "read"),
    ...(options.extraReads ?? []).map((id) => action(id, "read")),
    action("createIssue", "write"),
    action("mergePr", "destructive"),
  ]
  registerIntegrationDefinitions({
    pluginId: "github-delivery",
    definitions: [
      {
        id: "github",
        label: "GitHub",
        allowedOrigins: ["https://api.github.com"],
        authStrategies: [
          { id: "github-app", type: "app", label: "App", providerId: "github-app" },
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
