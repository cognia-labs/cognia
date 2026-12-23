import type {
  AuthConnectionChangeEvent,
  AuthConnectionMetadata,
  AuthConnectionRef,
  IntegrationAccount,
  PluginContext,
  PluginDexieAPI,
} from "@cognia/plugin-sdk"
import { DEXIE_TABLES, INTEGRATION_ID, PLUGIN_ID } from "./env"
import { sendReaction, sendText } from "./integration"

interface TableState {
  primaryKey: string
  rows: Map<string, Record<string, unknown>>
}

function makeMemoryDexie(): { dexie: PluginDexieAPI; tables: Map<string, TableState> } {
  const tables = new Map<string, TableState>([
    [DEXIE_TABLES.sessions, { primaryKey: "id", rows: new Map() }],
    [DEXIE_TABLES.operations, { primaryKey: "operationId", rows: new Map() }],
    [DEXIE_TABLES.sourceEvents, { primaryKey: "id", rows: new Map() }],
    [DEXIE_TABLES.transcriptSegments, { primaryKey: "id", rows: new Map() }],
    [DEXIE_TABLES.artifacts, { primaryKey: "id", rows: new Map() }],
    [DEXIE_TABLES.eventOutbox, { primaryKey: "sessionId", rows: new Map() }],
    [DEXIE_TABLES.schedules, { primaryKey: "id", rows: new Map() }],
  ])

  const makeTable = (name: string) => {
    const clean = name.includes(":") ? name.slice(name.indexOf(":") + 1) : name
    const state = tables.get(clean)
    if (!state) throw new Error(`Unknown fake Dexie table: ${name}`)
    return {
      name: clean,
      async get(key: string) {
        const row = state.rows.get(key)
        return row ? structuredClone(row) : undefined
      },
      async put(value: Record<string, unknown>) {
        const key = String(value[state.primaryKey])
        state.rows.set(key, structuredClone(value))
        return key
      },
      async delete(key: string) {
        state.rows.delete(key)
      },
      async bulkDelete(keys: string[]) {
        for (const k of keys) state.rows.delete(k)
      },
      async toArray() {
        return [...state.rows.values()].map((r) => structuredClone(r))
      },
      where(field: string) {
        // Rows of a range in index order, as Dexie's Collection reads them.
        const range = (inRange: (value: never) => boolean) => {
          let accepts = (_row: Record<string, unknown>) => true
          let max = Infinity
          const matches = () =>
            [...state.rows.entries()]
              .filter(([, row]) => row[field] !== undefined && inRange(row[field] as never))
              .sort(([, a], [, b]) => ((a[field] as never) < (b[field] as never) ? -1 : 1))
              .filter(([, row]) => accepts(row))
              .slice(0, max)
          const collection = {
            filter(accept: typeof accepts) {
              accepts = accept
              return collection
            },
            limit(count: number) {
              max = count
              return collection
            },
            toArray: async () => matches().map(([, row]) => structuredClone(row)),
            primaryKeys: async () => matches().map(([key]) => key),
            async delete() {
              const found = matches()
              for (const [key] of found) state.rows.delete(key)
              return found.length
            },
          }
          return collection
        }
        return {
          above: (bound: never) => range((value) => value > bound),
          below: (bound: never) => range((value) => value < bound),
          equals(target: unknown) {
            const matches = () =>
              [...state.rows.entries()].filter(([, row]) => row[field] === target)
            return {
              async toArray() {
                return matches().map(([, row]) => structuredClone(row))
              },
              async first() {
                const first = matches()[0]
                return first ? structuredClone(first[1]) : undefined
              },
              async delete() {
                const list = matches()
                for (const [k] of list) state.rows.delete(k)
                return list.length
              },
            }
          },
        }
      },
    }
  }

  // Dexie serializes conflicting writes. In particular, an acknowledgement
  // must not overwrite a newer event committed by another runtime.
  let writes = Promise.resolve()
  const rawDb = {
    table: makeTable,
    async transaction<T>(_mode: string, _tables: unknown, fn: () => Promise<T>): Promise<T> {
      const result = writes.then(fn)
      writes = result.then(
        () => undefined,
        () => undefined
      )
      return result
    },
  }

  const dexie: PluginDexieAPI = {
    table: makeTable as unknown as PluginDexieAPI["table"],
    rawDb: () => rawDb as unknown as ReturnType<PluginDexieAPI["rawDb"]>,
  }

  return { dexie, tables }
}

export interface FakeMeetingHost {
  ctx: PluginContext
  secrets: Map<string, string>
  connections: Array<AuthConnectionMetadata & { method?: string }>
  accounts: IntegrationAccount[]
  requestMock: jest.Mock
  openExternalUrlMock: jest.Mock
  requestGrantMock: jest.Mock
  aiChatMock: jest.Mock
  openViewContainerMock: jest.Mock
  createArtifactMock: jest.Mock
  openArtifactMock: jest.Mock
  registeredQuickActions: Array<{ id: string; title: string }>
  registeredTools: Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>
  registeredCommands: Map<string, { handler: (args: string) => Promise<unknown> }>
  registeredSchedulers: Map<string, () => Promise<unknown>>
  disposers: Array<() => void | Promise<void>>
  emitConnectionChange: (event: AuthConnectionChangeEvent) => void
}

export function createFakeMeetingHost(
  options: {
    connections?: Array<AuthConnectionMetadata & { method?: string }>
    config?: Record<string, unknown>
  } = {}
): FakeMeetingHost {
  const { dexie } = makeMemoryDexie()
  const secrets = new Map<string, string>()
  const connections: Array<AuthConnectionMetadata & { method?: string }> = options.connections ?? [
    {
      ref: "conn_feishu_bot_1" as AuthConnectionRef,
      providerId: "feishu-user-oauth",
      accountLabel: "Acme Corp",
      tenantLabel: "Acme Corp",
      principalKind: "bot",
      method: "client-credentials",
      issuer: "https://accounts.feishu.cn",
      scopes: ["vc:meeting.bot.join:write"],
      status: "connected",
      revision: 1,
    },
  ]
  const accounts: IntegrationAccount[] = [
    {
      id: "acct_feishu_bot_1",
      pluginId: PLUGIN_ID,
      integrationId: INTEGRATION_ID,
      providerId: "feishu-user-oauth",
      connectionId: "conn_feishu_bot_1",
      authSessionId: "conn_feishu_bot_1",
      remoteAccountId: "conn_feishu_bot_1",
      label: "Acme Corp",
      enabled: true,
      health: "healthy",
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    },
  ]

  const requestMock = jest.fn(
    async (integrationAccountId: string, url: string, _init?: unknown) => {
      void integrationAccountId
      if (url.includes("/open-apis/bot/v3/info")) {
        return {
          status: 200,
          headers: {},
          data: { code: 0, bot: { app_name: "Cognia Meeting Assistant", open_id: "ou_bot_1" } },
        }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    }
  )

  const openExternalUrlMock = jest.fn(async (_url: string) => true)
  const grantedOperations = new Set<string>()
  const requestGrantMock = jest.fn(
    async (ref: string, grant: { operations: string[]; scopes: string[] }) => {
      const connection = connections.find((candidate) => candidate.ref === ref)
      if (connection) connection.scopes = [...new Set([...connection.scopes, ...grant.scopes])]
      for (const operation of grant.operations) grantedOperations.add(operation)
      return { granted: true as const }
    }
  )
  const openViewContainerMock = jest.fn(async (_id: string) => undefined)
  const createArtifactMock = jest.fn(async () => "ws_art_1")
  const openArtifactMock = jest.fn()
  const registeredQuickActions: Array<{ id: string; title: string }> = []
  const aiChatMock = jest.fn(async function* () {
    yield { content: "Summary: Decided to ship v1 [seg_1].", finishReason: "stop" as const }
  })

  const registeredTools = new Map<
    string,
    { execute: (args: Record<string, unknown>) => Promise<unknown> }
  >()
  const registeredCommands = new Map<string, { handler: (args: string) => Promise<unknown> }>()
  const registeredSchedulers = new Map<string, () => Promise<unknown>>()
  const disposers: Array<() => void | Promise<void>> = []
  const connectionListeners = new Set<(event: AuthConnectionChangeEvent) => void>()

  const ctx = {
    pluginId: PLUGIN_ID,
    config: options.config ?? {},
    dexie,
    secrets: {
      store: jest.fn(async (key: string, value: string) => {
        secrets.set(key, value)
      }),
      get: jest.fn(async (key: string) => secrets.get(key) ?? null),
      delete: jest.fn(async (key: string) => {
        secrets.delete(key)
      }),
      has: jest.fn(async (key: string) => secrets.has(key)),
      keys: jest.fn(async () => [...secrets.keys()]),
      onDidChange: jest.fn(() => () => {}),
    },
    auth: {
      connections: {
        list: jest.fn(
          async (filter?: { principalKind?: string; method?: string; service?: string }) =>
            connections.filter((c) => {
              if (filter?.principalKind && c.principalKind !== filter.principalKind) return false
              if (filter?.method && c.method !== filter.method) return false
              return true
            })
        ),
        get: jest.fn(async (req?: { principalKind?: string; method?: string; service?: string }) =>
          connections.find((c) => {
            if (req?.principalKind && c.principalKind !== req.principalKind) return false
            if (req?.method && c.method !== req.method) return false
            return c.status === "connected"
          })
        ),
        requestGrant: requestGrantMock,
        onDidChange: jest.fn((listener: (event: AuthConnectionChangeEvent) => void) => {
          connectionListeners.add(listener)
          return () => {
            connectionListeners.delete(listener)
          }
        }),
      },
    },
    integrations: {
      listAccounts: jest.fn(async () => [...accounts]),
      createAccount: jest.fn(async (input: Record<string, unknown>) => {
        const created: IntegrationAccount = {
          id: `acct_${accounts.length + 1}`,
          pluginId: PLUGIN_ID,
          integrationId: String(input.integrationId ?? INTEGRATION_ID),
          providerId: String(input.providerId ?? "feishu-user-oauth"),
          connectionId: String(input.connectionId ?? ""),
          authSessionId: String(input.authSessionId ?? ""),
          remoteAccountId: String(input.remoteAccountId ?? ""),
          label: String(input.label ?? "Bot"),
          enabled: true,
          health: "healthy",
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        }
        accounts.push(created)
        return created
      }),
      updateAccount: jest.fn(async (id: string, patch: Record<string, unknown>) => {
        const idx = accounts.findIndex((a) => a.id === id)
        if (idx >= 0) accounts[idx] = { ...accounts[idx]!, ...patch }
        return accounts[idx]!
      }),
      authenticatedRequest: requestMock,
      publishEvent: jest.fn(async () => ({ inserted: true })),
      executeAction: jest.fn(
        async (action: Parameters<PluginContext["integrations"]["executeAction"]>[0]) => {
          if (!grantedOperations.has(`${action.integrationId}.${action.actionId}`)) {
            throw Object.assign(new Error("Grant required"), { name: "ConsumerGrantRequired" })
          }
          const handler = action.actionId === "sendReaction" ? sendReaction : sendText
          const output = await handler(action.input, {
            connection: connections[0],
            authenticatedRequest: (url: string, init?: unknown) =>
              requestMock(action.accountId, url, init),
          } as unknown as Parameters<typeof handler>[1])
          return { status: "succeeded", output }
        }
      ),
      cancelAction: jest.fn(async () => ({ status: "cancelled" })),
    },
    ai: {
      chat: aiChatMock,
      getDefaultModel: jest.fn(() => "claude-sonnet-4-5"),
      getDefaultProvider: jest.fn(() => "anthropic"),
    },
    ui: {
      openViewContainer: openViewContainerMock,
      openExternalUrl: openExternalUrlMock,
      showToast: jest.fn(),
      showNotification: jest.fn(),
      navigate: jest.fn(() => true),
    },
    agent: {
      registerTool: jest.fn(
        (tool: { name: string; execute: (a: Record<string, unknown>) => Promise<unknown> }) => {
          registeredTools.set(tool.name, { execute: tool.execute })
          return () => registeredTools.delete(tool.name)
        }
      ),
    },
    commands: {
      registerSlashCommand: jest.fn(
        (cmd: { id: string; handler: (a: string) => Promise<unknown> }) => {
          registeredCommands.set(cmd.id, { handler: cmd.handler })
          return () => registeredCommands.delete(cmd.id)
        }
      ),
    },
    artifact: {
      createArtifact: createArtifactMock,
      openArtifact: openArtifactMock,
    },
    quickActions: {
      register: jest.fn((action: { id: string; title: string }) => {
        registeredQuickActions.push(action)
        return () => {}
      }),
      registerMany: jest.fn((actions: Array<{ id: string; title: string }>) => {
        registeredQuickActions.push(...actions)
        return () => {}
      }),
    },
    scheduler: {
      registerHandler: jest.fn((name: string, fn: () => Promise<unknown>) => {
        registeredSchedulers.set(name, fn)
        return () => registeredSchedulers.delete(name)
      }),
    },
    lifecycle: {
      signal: new AbortController().signal,
      onDispose: jest.fn((fn: () => void | Promise<void>) => {
        disposers.push(fn)
      }),
    },
  } as unknown as PluginContext

  return {
    ctx,
    secrets,
    connections,
    accounts,
    requestMock,
    openExternalUrlMock,
    requestGrantMock,
    aiChatMock,
    openViewContainerMock,
    createArtifactMock,
    openArtifactMock,
    registeredQuickActions,
    registeredTools,
    registeredCommands,
    registeredSchedulers,
    disposers,
    emitConnectionChange: (event: AuthConnectionChangeEvent) => {
      for (const listener of [...connectionListeners]) listener(event)
    },
  }
}
