import type { PluginAuthConnectionsAPI } from "@cognia/plugin-contract/lib/plugin/api/auth-api"
import type {
  AuthConnectionMetadata,
  AuthConnectionRef,
  AuthMethod,
  AuthPrincipalKind,
} from "@cognia/plugin-contract/types/plugin/plugin-auth"
import type { PluginIntegrationDef } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  getAuthConnection,
  listAuthConnections,
  type AuthConnectionRow,
} from "@/lib/db/auth-connections"
import {
  listConnectionBindings,
  putConnectionBinding,
  removeConnectionBinding,
} from "@/lib/db/connection-bindings"
import { createIntegrationAccount, updateIntegrationAccount } from "@/lib/db/integrations"
import {
  listServiceConnections,
  putCapabilityGrant,
  hasPendingConnectionCleanup,
} from "@/lib/db/external-services"
import { getPlugin } from "@/lib/db/plugins"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { listRegisteredIntegrations } from "@/lib/integrations/registry"
import {
  AuthConnectionApiError,
  authStrategyMatchesProvider,
  connectionAccess,
  connectionMetadata,
  pluginReader,
} from "./connection-access"
import { getConnectionManager } from "./connection-manager"
import { getProvider, listProviders } from "./auth-provider-registry"
import { connectProvider } from "./connect"
import { requestConnectionPrompt, type ConnectionGrantOperation } from "./connection-prompts"

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
const VALID_PRINCIPAL_KINDS = new Set<AuthPrincipalKind>(["user", "bot", "service"])
const VALID_AUTH_METHODS = new Set<AuthMethod>([
  "oauth-pkce",
  "oauth-confidential",
  "client-credentials",
  "device-code",
  "api-key",
])

function assertConnectionFilters(filter: {
  principalKind?: AuthPrincipalKind
  method?: AuthMethod
}): void {
  if (filter.principalKind !== undefined && !VALID_PRINCIPAL_KINDS.has(filter.principalKind)) {
    throw new AuthConnectionApiError(
      "invalid-request",
      `Unsupported principalKind: ${String(filter.principalKind)}`
    )
  }
  if (filter.method !== undefined && !VALID_AUTH_METHODS.has(filter.method)) {
    throw new AuthConnectionApiError(
      "invalid-request",
      `Unsupported auth method: ${String(filter.method)}`
    )
  }
}
const HTTP_METHODS = new Set([
  ...READ_METHODS,
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "CONNECT",
  "TRACE",
])

async function targetOperations(pluginId: string, providerId: string, operations: string[]) {
  const targets = new Map<PluginIntegrationDef, ConnectionGrantOperation[]>()
  const definitions = []
  for (const definition of listRegisteredIntegrations(pluginId)) {
    if (
      (
        await Promise.all(
          definition.authStrategies.map((strategy) =>
            authStrategyMatchesProvider(strategy, providerId, pluginId)
          )
        )
      ).some(Boolean)
    )
      definitions.push(definition)
  }
  for (const operation of operations) {
    // CapabilityGrant uses pattern syntax. A consumer can approve exact ids
    // only, even when its own manifest attempts to declare a wildcard id.
    if (operation.includes("*"))
      throw new AuthConnectionApiError("unknown-operation", `Operation must be exact: ${operation}`)
    const matches = definitions.flatMap((definition) => {
      const actions = definition.actions.filter(
        (candidate) => (candidate.operationId ?? `${definition.id}.${candidate.id}`) === operation
      )
      const method = operation.startsWith(`${definition.id}.request.`)
        ? operation.slice(`${definition.id}.request.`.length)
        : undefined
      const raw = method !== undefined && HTTP_METHODS.has(method)
      return [
        ...actions.map((action) => ({
          definition,
          operation: {
            id: operation,
            label: action.label,
            integrationLabel: definition.label,
            risk: action.risk,
          } satisfies ConnectionGrantOperation,
        })),
        ...(raw
          ? [
              {
                definition,
                operation: {
                  id: operation,
                  label: operation,
                  integrationLabel: definition.label,
                  risk: READ_METHODS.has(method) ? "read" : "write",
                } satisfies ConnectionGrantOperation,
              },
            ]
          : []),
      ]
    })
    // Ambiguous semantic ids must not silently grant more than the user selected.
    if (matches.length !== 1)
      throw new AuthConnectionApiError(
        "unknown-operation",
        `Unknown or ambiguous operation: ${operation}`
      )
    const { definition, operation: item } = matches[0]
    targets.set(definition, [...(targets.get(definition) ?? []), item])
  }
  return targets
}

export function createAuthConnectionsAPI(
  pluginId: string,
  hasPermission: (permission: string) => boolean
): PluginAuthConnectionsAPI {
  const check = () => {
    if (!hasPermission("auth:consume"))
      throw new Error(
        'ctx.auth.connections requires the "auth:consume" permission to be granted and not revoked.'
      )
  }
  const { checked, visible, connected: readConnected } = connectionAccess(pluginId, check)
  const connected: typeof readConnected = async (ref) =>
    (await checked(() => hasPendingConnectionCleanup(ref, pluginId)))
      ? undefined
      : readConnected(ref)
  const name = async () => {
    const manifest = (await checked(() => getPlugin(pluginId)))?.manifest
    return typeof manifest?.name === "string" ? manifest.name : pluginId
  }

  async function resolveMethodOf(
    row: Awaited<ReturnType<typeof listAuthConnections>>[number]
  ): Promise<AuthMethod | undefined> {
    if (row.authMethod) return row.authMethod
    const mgr = getConnectionManager()
    return typeof mgr.getAuthMethod === "function" ? mgr.getAuthMethod(row.id) : undefined
  }

  // Scoped in-memory selection cache for filtered queries (principalKind/method)
  // so a single plugin using both `user` and `bot` connections on the same
  // `providerId` does not clobber its persisted `[pluginId, providerId]` slot.
  const filteredBindings = new Map<string, { providerId: string; ref: AuthConnectionRef }>()
  const filteredBindingKey = (
    providerId: string,
    principalKind?: AuthPrincipalKind,
    method?: AuthMethod
  ) => `${providerId}|${principalKind ?? "*"}|${method ?? "*"}`

  async function matchesIdentityFilter(
    row: Awaited<ReturnType<typeof listAuthConnections>>[number],
    filter: { principalKind?: AuthPrincipalKind; method?: AuthMethod }
  ): Promise<{ ok: boolean; method?: AuthMethod }> {
    if (filter.principalKind !== undefined && row.principalKind !== filter.principalKind) {
      return { ok: false }
    }
    const actual =
      row.authMethod !== undefined
        ? row.authMethod
        : !row.hostMetadata && !row.legacySessionId
          ? await checked(() => resolveMethodOf(row))
          : undefined
    if (filter.method !== undefined && actual !== filter.method) {
      return { ok: false }
    }
    return { ok: true, method: actual }
  }

  async function list(
    filter: {
      providerId?: string
      service?: string
      principalKind?: AuthPrincipalKind
      method?: AuthMethod
    } = {}
  ) {
    assertConnectionFilters(filter)
    const rows = await checked(() => listAuthConnections(filter.providerId))
    const result: AuthConnectionMetadata[] = []
    const readPlugin = pluginReader()
    for (const row of rows) {
      if (!(await visible(row, filter.service, readPlugin))) continue
      const matched = await matchesIdentityFilter(row, filter)
      if (!matched.ok) continue
      const meta = connectionMetadata(row)
      if (matched.method !== undefined && meta.method === undefined) {
        meta.method = matched.method
      }
      result.push(meta)
    }
    check()
    return result
  }

  return {
    list,
    async get(request) {
      const credentialContext = pluginExecutionContext(pluginId)
      check()
      request = { ...request, scopes: [...(request.scopes ?? [])] }
      assertConnectionFilters(request)
      if (Boolean(request.providerId) === Boolean(request.service))
        throw new AuthConnectionApiError(
          "invalid-request",
          "Specify exactly one providerId or service"
        )
      const scopes = [...(request.scopes ?? [])]
      const candidates = (await list(request)).filter(
        (row) => row.status === "connected" && scopes.every((scope) => row.scopes.includes(scope))
      )
      const hasIdentityFilter = request.principalKind !== undefined || request.method !== undefined
      if (hasIdentityFilter) {
        for (const candidate of candidates) {
          const fKey = filteredBindingKey(
            candidate.providerId,
            request.principalKind,
            request.method
          )
          if (filteredBindings.get(fKey)?.ref !== candidate.ref) continue
          const current = await connected(candidate.ref)
          const matched = current ? await matchesIdentityFilter(current, request) : { ok: false }
          if (
            current &&
            (await visible(current, request.service)) &&
            scopes.every((scope) => current.scopes.includes(scope)) &&
            matched.ok
          ) {
            const meta = connectionMetadata(current)
            if (matched.method !== undefined && meta.method === undefined) {
              meta.method = matched.method
            }
            return meta
          }
          filteredBindings.delete(fKey)
        }
      }
      // The account chosen earlier for what is asked now, when it cannot be used
      // as it is. Only a person replaces it: another account acts as somebody else.
      let unavailable: Awaited<ReturnType<typeof getAuthConnection>>
      const isForRequest = async (row: AuthConnectionRow) =>
        (request.providerId
          ? row.providerId === request.providerId
          : await visible(row, request.service)) && (await matchesIdentityFilter(row, request)).ok
      if (hasIdentityFilter)
        for (const [key, { providerId, ref }] of filteredBindings) {
          if (key !== filteredBindingKey(providerId, request.principalKind, request.method))
            continue
          const row = await checked(() => getAuthConnection(ref))
          if (!row || row.status === "revoked" || row.status === "tombstoned")
            filteredBindings.delete(key)
          else if (await isForRequest(row)) unavailable ??= row
        }
      const bindings = await checked(() => listConnectionBindings(pluginId))
      const liveBindingByProvider = new Map<string, Awaited<ReturnType<typeof getAuthConnection>>>()
      for (const binding of bindings) {
        const row = await checked(() => getAuthConnection(binding.connectionRef))
        if (
          !row ||
          row.status === "revoked" ||
          row.status === "tombstoned" ||
          !(await visible(row)) ||
          row.providerId !== binding.providerId
        ) {
          await checked(() => removeConnectionBinding(pluginId, binding.providerId))
          continue
        }
        liveBindingByProvider.set(binding.providerId, row)
        const candidate = candidates.find((item) => item.ref === binding.connectionRef)
        if (candidate) {
          const current = await connected(candidate.ref)
          if (
            current &&
            scopes.every((scope) => current.scopes.includes(scope)) &&
            (await matchesIdentityFilter(current, request)).ok
          ) {
            const meta = connectionMetadata(current)
            if (candidate.method !== undefined && meta.method === undefined) {
              meta.method = candidate.method
            }
            return meta
          }
        }
        if (await isForRequest(row)) unavailable ??= row
      }
      let selected: AuthConnectionMetadata | undefined
      if (unavailable) {
        if (!request.interactive) return undefined
        const chosen = unavailable
        const pluginName = await name()
        const decision = await checked(() =>
          requestConnectionPrompt({
            kind: "picker",
            pluginId,
            pluginName,
            candidates,
            unavailable: connectionMetadata(chosen),
          })
        )
        if (decision.kind === "selected")
          selected = candidates.find((row) => row.ref === decision.ref)
        else if (decision.kind === "reconnect") {
          const ref = await checked(() =>
            connectProvider({
              providerId: chosen.providerId,
              reconnect: chosen.id,
              scopes: [...new Set([...chosen.scopes, ...scopes])],
              credentialContext,
            })
          )
          const row = ref === chosen.id ? await connected(ref) : undefined
          if (row) selected = connectionMetadata(row)
        }
      } else if (candidates.length === 1) selected = candidates[0]
      else if (!candidates.length && request.interactive) {
        const providers = []
        for (const provider of listProviders()) {
          if (request.providerId && provider.id !== request.providerId) continue
          if (
            await visible(
              { providerId: provider.id, ownerPluginId: provider.pluginId },
              request.service
            )
          )
            providers.push(provider)
        }
        if (!providers.length) return undefined
        if (providers.length !== 1)
          throw new AuthConnectionApiError(
            "invalid-request",
            "Specify a provider for an ambiguous service"
          )
        const provider = providers[0]
        const pluginName = await name()
        const decision = await checked(() =>
          requestConnectionPrompt({
            kind: "sign-in",
            pluginId,
            pluginName,
            providerId: provider.id,
            providerLabel: provider.label,
            scopes,
          })
        )
        if (decision.kind !== "sign-in") return undefined
        if (
          getProvider(provider.id) !== provider ||
          !(await visible(
            { providerId: provider.id, ownerPluginId: provider.pluginId },
            request.service
          ))
        )
          return undefined
        let connectMethod = request.method
        if (!connectMethod && request.principalKind !== undefined) {
          const ownerManifest = provider.pluginId
            ? (await checked(() => getPlugin(provider.pluginId!)))?.manifest
            : undefined
          const declarations = (
            ownerManifest as
              { authProviders?: Array<{ id?: string; methods?: AuthMethod[] }> } | undefined
          )?.authProviders
          const declaredMethods = declarations?.find((item) => item.id === provider.id)?.methods
          if (request.principalKind === "bot" && declaredMethods?.includes("client-credentials")) {
            connectMethod = "client-credentials"
          } else if (request.principalKind === "user" && declaredMethods) {
            connectMethod = (["oauth-pkce", "oauth-confidential", "device-code"] as const).find(
              (m) => declaredMethods.includes(m)
            )
          }
        }
        const ref = await checked(() =>
          connectProvider({
            providerId: provider.id,
            scopes,
            ...(connectMethod ? { method: connectMethod } : {}),
            credentialContext,
          })
        )
        const row = await connected(ref)
        if (row && (await matchesIdentityFilter(row, request)).ok) {
          selected = connectionMetadata(row)
        }
      } else if (candidates.length > 1 && request.interactive) {
        const pluginName = await name()
        const decision = await checked(() =>
          requestConnectionPrompt({
            kind: "picker",
            pluginId,
            pluginName,
            candidates,
          })
        )
        if (decision.kind === "selected")
          selected = candidates.find((row) => row.ref === decision.ref)
      }
      if (!selected) return undefined
      const current = await connected(selected.ref)
      const finalMatch = current ? await matchesIdentityFilter(current, request) : { ok: false }
      if (
        !current ||
        !(await visible(current, request.service)) ||
        !scopes.every((scope) => current.scopes.includes(scope)) ||
        !finalMatch.ok
      )
        return undefined
      const existingProviderBinding = liveBindingByProvider.get(current.providerId)
      const preservesOtherIdentityBinding =
        hasIdentityFilter &&
        existingProviderBinding !== undefined &&
        existingProviderBinding.id !== current.id &&
        existingProviderBinding.status === "connected" &&
        (existingProviderBinding.principalKind !== current.principalKind ||
          (request.method !== undefined && existingProviderBinding.authMethod !== request.method))
      if (preservesOtherIdentityBinding) {
        // Verify disconnect race fence without overwriting the other identity's persisted slot.
        const stillAlive = await connected(current.id)
        if (!stillAlive || stillAlive.revision !== current.revision) return undefined
        filteredBindings.set(
          filteredBindingKey(current.providerId, request.principalKind, request.method),
          { providerId: current.providerId, ref: current.id }
        )
      } else {
        const bound = await checked(() =>
          putConnectionBinding(pluginId, current.providerId, current.id, current.revision)
        )
        if (!bound) return undefined
        if (hasIdentityFilter) {
          filteredBindings.set(
            filteredBindingKey(current.providerId, request.principalKind, request.method),
            { providerId: current.providerId, ref: current.id }
          )
        }
      }
      const meta = connectionMetadata(current)
      if (finalMatch.method !== undefined && meta.method === undefined) {
        meta.method = finalMatch.method
      }
      return meta
    },
    async requestGrant(ref, request) {
      const credentialContext = pluginExecutionContext(pluginId)
      check()
      if (await checked(() => hasPendingConnectionCleanup(ref, pluginId)))
        return { granted: false, reason: "connection-unavailable" }
      if (
        !Array.isArray(request.operations) ||
        !request.operations.length ||
        request.operations.some((operation) => typeof operation !== "string" || !operation)
      )
        throw new AuthConnectionApiError("invalid-request", "At least one operation is required")
      const operations = [...new Set(request.operations)]
      const scopes = [...new Set(request.scopes ?? [])]
      let connection = await connected(ref)
      if (!connection) return { granted: false, reason: "connection-unavailable" }
      const providerId = connection.providerId
      const targets = await checked(() => targetOperations(pluginId, providerId, operations))
      if (!scopes.every((scope) => connection?.scopes.includes(scope))) {
        const before = connection
        const provider = getProvider(before.providerId)
        const pluginName = await name()
        const decision = await checked(() =>
          requestConnectionPrompt({
            kind: "add-scopes",
            pluginId,
            pluginName,
            connection: connectionMetadata(before),
            scopes: scopes.filter((scope) => !before.scopes.includes(scope)),
          })
        )
        if (decision.kind !== "reconnect") return { granted: false, reason: "scopes-unavailable" }
        connection = await connected(ref)
        if (
          !connection ||
          connection.revision !== before.revision ||
          !provider ||
          getProvider(before.providerId) !== provider
        )
          return { granted: false, reason: "scopes-unavailable" }
        const union = [...new Set([...before.scopes, ...scopes])]
        const reconnected = await checked(() =>
          connectProvider({
            providerId: before.providerId,
            reconnect: ref,
            scopes: union,
            credentialContext,
          })
        )
        connection = await connected(ref)
        if (
          reconnected !== ref ||
          !connection ||
          !union.every((scope) => connection?.scopes.includes(scope))
        )
          return { granted: false, reason: "scopes-unavailable" }
      }
      const granted = {
        granted: true as const,
        ref,
        connectionRevision: connection.revision,
        operations,
        scopes,
      }
      if (connection.ownerPluginId === pluginId) return granted
      const pluginName = await name()
      const approvedConnection = connection
      const decision = await checked(() =>
        requestConnectionPrompt({
          kind: "grant",
          pluginId,
          pluginName,
          connection: connectionMetadata(approvedConnection),
          operations: [...targets.values()].flat(),
          scopes,
        })
      )
      if (decision.kind !== "approved")
        return { granted: false, reason: decision.kind === "denied" ? "denied" : "dismissed" }
      const current = await connected(ref)
      if (!current || current.revision !== connection.revision)
        return { granted: false, reason: "connection-unavailable" }
      const currentTargets = await checked(() =>
        targetOperations(pluginId, current.providerId, operations)
      )
      if (
        [...targets.keys()].some((definition) => !currentTargets.has(definition)) ||
        JSON.stringify([...targets.values()]) !== JSON.stringify([...currentTargets.values()])
      )
        throw new AuthConnectionApiError("unknown-operation", "Integration changed during approval")
      for (const [definition, approved] of targets) {
        const account = await checked(() =>
          createIntegrationAccount(pluginId, {
            integrationId: definition.id,
            providerId: current.providerId,
            connectionId: ref,
            authSessionId: current.legacySessionId ?? ref,
            remoteAccountId: current.principalId,
            label: current.accountLabel,
          })
        )
        const projections = (await checked(() => listServiceConnections({ pluginId }))).filter(
          (row) =>
            row.providerRef.kind === "integration" &&
            row.providerRef.accountId === account.id &&
            row.providerRef.authConnectionRef === ref
        )
        if (!projections.length)
          throw new AuthConnectionApiError(
            "projection-unavailable",
            "Integration has no projected service connection"
          )
        for (const projection of projections) {
          await checked(() =>
            putCapabilityGrant({
              id: crypto.randomUUID(),
              connectionId: projection.id,
              consumerPluginId: pluginId,
              connectionRevision: current.revision,
              providerFingerprint: projection.providerFingerprint,
              accountId: account.id,
              operationPatterns: approved.map((item) => item.id),
              allowDestructive: approved.some((item) => item.risk === "destructive"),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            })
          )
        }
        await checked(() =>
          updateIntegrationAccount(pluginId, account.id, { enabled: true, health: "unknown" })
        )
      }
      const final = await connected(ref)
      if (!final || final.revision !== current.revision)
        return { granted: false, reason: "connection-unavailable" }
      return granted
    },
    onDidChange(listener, filter) {
      check()
      let active = true
      let pending = Promise.resolve()
      const unsubscribe = getConnectionManager().onDidChange((event, kind) => {
        if (
          !active ||
          !hasPermission("auth:consume") ||
          (filter?.providerId !== undefined && event.providerId !== filter.providerId)
        )
          return
        // Serialize async manifest checks, preserving the manager's event order.
        pending = pending
          .then(async () => {
            if (!active || !hasPermission("auth:consume")) return
            const row = await checked(() => getAuthConnection(event.ref))
            if (!row || !(await visible(row))) return
            if (!active) return
            check()
            const resolvedMethod = event.method ?? row.authMethod
            const metadata: AuthConnectionMetadata = {
              ref: event.ref,
              providerId: event.providerId,
              accountLabel: event.accountLabel,
              principalKind: event.principalKind,
              ...(resolvedMethod !== undefined ? { method: resolvedMethod } : {}),
              issuer: event.issuer,
              tenantLabel: event.tenantLabel,
              scopes: [...event.scopes],
              status: event.status,
              revision: event.revision,
            }
            listener({
              added: kind === "added" ? [metadata] : [],
              removed: kind === "removed" ? [metadata] : [],
              changed: kind === "changed" ? [metadata] : [],
            })
          })
          .catch(() => {
            // A revoked permission or failed manifest lookup must never emit metadata.
          })
      })
      return () => {
        active = false
        unsubscribe()
      }
    },
  }
}
