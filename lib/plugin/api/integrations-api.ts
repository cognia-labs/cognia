import { invokeEgressMethod } from "@/lib/plugin/security/permission-guard"
import {
  pluginEgressContextResolver,
  pluginExecutionContext,
} from "@/lib/plugin/core/invocation-identity"
import {
  AuthConnectionApiError,
  authStrategyMatchesProvider,
  connectionAccess,
} from "@/lib/plugin/auth/connection-access"
import type {
  IntegrationAccount,
  IntegrationAccountRef,
  IntegrationAccountInput,
  IntegrationActionJob,
  IntegrationEventEnvelope,
  IntegrationRequestInit,
  IntegrationSubscription,
  IntegrationSubscriptionInput,
  PluginIntegrationsAPI,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  getIntegrationActionJob,
  getIntegrationAccount,
  getIntegrationIngressEndpoint,
  listIntegrationAccounts,
  listIntegrationSubscriptions,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  authenticatedIntegrationRequest,
  cancelIntegrationActionJob,
  executeIntegrationAction,
  integrationApiBaseUrl,
} from "@/lib/integrations/action-runner"
import { publishIntegrationEvent } from "@/lib/integrations/events"
import { joinGithubAppEndpoint } from "@/lib/integrations/github-app-endpoint"
import { githubAppIdentity } from "@/lib/integrations/github-app"
import { getRegisteredIntegration, listRegisteredIntegrations } from "@/lib/integrations/registry"
import {
  checkIntegrationAccountHealth,
  listIntegrationResources,
} from "@/lib/integrations/providers"

import { resolveBotIntegrationBinding } from "./bot-integration-binding"

type IntegrationPermission =
  "integrations:read" | "integrations:events" | "integrations:execute" | "integrations:manage"

/**
 * An account as a plugin sees it: without what only the host keeps on it, such
 * as the recipient list (ADR-0239), which a plugin may neither read nor widen.
 */
export function toPluginAccount(row: IntegrationAccountRow): IntegrationAccount {
  const {
    outboundRecipients: _recipients,
    installation: _installation,
    deliveryCatchUp: _catchUp,
    webhookChange: _change,
    githubWebhookUrl: _webhookUrl,
    installationAsOf: _installationAsOf,
    connectionKeyId: _connectionKeyId,
    accessWhenReady: _accessWhenReady,
    repoWebhooks: _hooks,
    ...account
  } = row
  return account
}

function requirePermission(
  hasPermission: (permission: string) => boolean,
  permission: IntegrationPermission,
  method: string
): void {
  if (!hasPermission(permission)) {
    throw new Error(`${method} requires the "${permission}" permission`)
  }
}

export function createIntegrationsAPI(
  pluginId: string,
  hasPermission: (permission: string) => boolean
): PluginIntegrationsAPI {
  const instanceContext = pluginEgressContextResolver(pluginId)
  const api: PluginIntegrationsAPI = {
    listDefinitions() {
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.listDefinitions")
      return listRegisteredIntegrations(pluginId)
    },
    async listAccounts(integrationId?: string) {
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.listAccounts")
      return (await listIntegrationAccounts(pluginId, integrationId)).map(toPluginAccount)
    },
    async createAccount(input: IntegrationAccountInput): Promise<IntegrationAccount> {
      requirePermission(hasPermission, "integrations:manage", "ctx.integrations.createAccount")
      input = {
        ...input,
        ...(input.approvedOrigins ? { approvedOrigins: [...input.approvedOrigins] } : {}),
      }
      if (!getRegisteredIntegration(pluginId, input.integrationId)) {
        if (input.connectionId !== undefined)
          throw new AuthConnectionApiError(
            "integration-unregistered",
            "Integration is not registered"
          )
        throw new Error(`Integration "${input.integrationId}" is not registered`)
      }
      if (input.connectionId !== undefined) {
        if (typeof input.connectionId !== "string" || !input.connectionId.trim())
          throw new AuthConnectionApiError("connection-unavailable", "Connection is unavailable")
        const check = () =>
          requirePermission(hasPermission, "integrations:manage", "ctx.integrations.createAccount")
        const { connected, checked } = connectionAccess(pluginId, check)
        const row = await connected(
          input.connectionId as import("@cognia/plugin-contract/types/plugin/plugin-auth").AuthConnectionRef
        )
        if (!row)
          throw new AuthConnectionApiError("connection-unavailable", "Connection is unavailable")
        const definition = getRegisteredIntegration(pluginId, input.integrationId)?.definition
        if (!definition)
          throw new AuthConnectionApiError(
            "integration-unregistered",
            "Integration is not registered"
          )
        if (
          row.providerId !== input.providerId ||
          !(await checked(async () =>
            (
              await Promise.all(
                definition.authStrategies.map((strategy) =>
                  authStrategyMatchesProvider(strategy, row.providerId, pluginId)
                )
              )
            ).some(Boolean)
          ))
        )
          throw new AuthConnectionApiError(
            "provider-mismatch",
            "Integration provider does not match the connection"
          )
        return toPluginAccount(
          await checked(() =>
            createIntegrationAccount(pluginId, {
              ...input,
              connectionId: row.id,
              authSessionId: row.legacySessionId ?? row.id,
              remoteAccountId: row.principalId,
              label: row.accountLabel,
            })
          )
        )
      }
      return toPluginAccount(await createIntegrationAccount(pluginId, input))
    },
    async updateAccount(connectorAccountId, patch) {
      requirePermission(hasPermission, "integrations:manage", "ctx.integrations.updateAccount")
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new Error("ctx.integrations.updateAccount requires an object patch")
      }
      const updates: Partial<Pick<IntegrationAccount, "label" | "enabled">> = {}
      for (const key of Reflect.ownKeys(patch)) {
        if (key !== "label" && key !== "enabled") {
          throw new Error(
            `ctx.integrations.updateAccount: unsupported patch key "${String(key)}"; only label and enabled may be changed`
          )
        }
        const value = patch[key]
        if (key === "label") {
          if (typeof value !== "string") throw new Error("Account label must be a string")
          updates.label = value
        } else {
          if (typeof value !== "boolean") throw new Error("Account enabled must be a boolean")
          updates.enabled = value
        }
      }
      return toPluginAccount(await updateIntegrationAccount(pluginId, connectorAccountId, updates))
    },
    async removeAccount(connectorAccountId) {
      requirePermission(hasPermission, "integrations:manage", "ctx.integrations.removeAccount")
      const { deleteIntegrationAccount } = await import("@/lib/integrations/ingress-client")
      await deleteIntegrationAccount(pluginId, connectorAccountId)
    },
    async listSubscriptions(
      connectorAccountId?: IntegrationAccountRef
    ): Promise<IntegrationSubscription[]> {
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.listSubscriptions")
      if (connectorAccountId && typeof connectorAccountId !== "string") {
        const binding = await resolveBotIntegrationBinding(pluginId, connectorAccountId)
        const subscriptions = await listIntegrationSubscriptions(
          binding.account.pluginId,
          binding.account.id
        )
        // A repository-scoped installation sees only its repository's
        // subscriptions; other bindings are scoped by the bound account itself.
        return binding.repository
          ? subscriptions.filter(
              (subscription) =>
                subscription.resourceKind === "repository" &&
                subscription.resourceId?.toLowerCase() === binding.repository
            )
          : subscriptions
      }
      return listIntegrationSubscriptions(pluginId, connectorAccountId)
    },
    async listResources(query) {
      const credentialContext = pluginExecutionContext(pluginId)
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.listResources")
      if (typeof query.accountId !== "string") {
        const binding = await resolveBotIntegrationBinding(pluginId, query.accountId)
        if (binding.repository && query.kind !== "repository")
          throw new Error("Bot binding only permits scoped repository discovery")
        const page = await listIntegrationResources(
          binding.account.pluginId,
          { ...query, accountId: binding.account.id },
          credentialContext,
          {
            pluginId: binding.account.pluginId,
            integrationAccountId: binding.account.id,
            binding: { pluginId, ref: query.accountId },
          }
        )
        return binding.repository
          ? {
              ...page,
              items: page.items.filter((item) => item.id.toLowerCase() === binding.repository),
            }
          : page
      }
      return listIntegrationResources(
        pluginId,
        { ...query, accountId: query.accountId },
        credentialContext
      )
    },
    async checkAccountHealth(connectorAccountId) {
      const credentialContext = pluginExecutionContext(pluginId)
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.checkAccountHealth")
      if (typeof connectorAccountId !== "string") {
        const binding = await resolveBotIntegrationBinding(pluginId, connectorAccountId)
        return checkIntegrationAccountHealth(
          binding.account.pluginId,
          binding.account.id,
          credentialContext,
          {
            pluginId: binding.account.pluginId,
            integrationAccountId: binding.account.id,
            binding: { pluginId, ref: connectorAccountId },
          }
        )
      }
      return checkIntegrationAccountHealth(pluginId, connectorAccountId, credentialContext)
    },
    async createSubscription(
      input: IntegrationSubscriptionInput
    ): Promise<IntegrationSubscription> {
      requirePermission(hasPermission, "integrations:manage", "ctx.integrations.createSubscription")
      const definition = getRegisteredIntegration(pluginId, input.integrationId)?.definition
      if (!definition) throw new Error(`Integration "${input.integrationId}" is not registered`)
      if (
        input.inboxProjectionId &&
        !definition.inboxProjections?.some(
          (projection) => projection.id === input.inboxProjectionId
        )
      ) {
        throw new Error(`Inbox projection "${input.inboxProjectionId}" is not declared`)
      }
      const account = await getIntegrationAccount(pluginId, input.accountId)
      if (account) await joinGithubAppEndpoint(account)
      return createIntegrationSubscription(pluginId, input)
    },
    async removeSubscription(subscriptionId) {
      const credentialContext = pluginExecutionContext(pluginId)
      requirePermission(hasPermission, "integrations:manage", "ctx.integrations.removeSubscription")
      const { removeSubscription } = await import("@/lib/integrations/subscription-setup")
      await removeSubscription(pluginId, subscriptionId, credentialContext)
    },
    async publishEvent(event: IntegrationEventEnvelope) {
      requirePermission(hasPermission, "integrations:events", "ctx.integrations.publishEvent")
      const result = await publishIntegrationEvent(pluginId, event)
      return { inserted: result.inserted }
    },
    async executeAction(input): Promise<IntegrationActionJob> {
      const credentialContext = pluginExecutionContext(pluginId)
      requirePermission(hasPermission, "integrations:execute", "ctx.integrations.executeAction")
      return executeIntegrationAction(pluginId, input, undefined, credentialContext)
    },
    async getActionJob(jobId) {
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.getActionJob")
      const job = await getIntegrationActionJob(jobId)
      if (job?.pluginId === pluginId) return job
      if (job?.botBinding?.pluginId === pluginId) return job
      return undefined
    },
    async cancelAction(jobId) {
      requirePermission(hasPermission, "integrations:execute", "ctx.integrations.cancelAction")
      const job = await getIntegrationActionJob(jobId)
      if (job?.botBinding?.pluginId === pluginId) {
        const binding = await resolveBotIntegrationBinding(pluginId, job.botBinding)
        if (binding.account.id === job.accountId) return cancelIntegrationActionJob(jobId)
      }
      if (!job || job.pluginId !== pluginId) {
        throw new Error(`Integration action job "${jobId}" was not found`)
      }
      return cancelIntegrationActionJob(jobId)
    },
    async authenticatedRequest<T>(
      connectorAccountId: IntegrationAccountRef,
      input: string,
      init?: IntegrationRequestInit
    ) {
      const credentialContext = pluginExecutionContext(pluginId)
      requirePermission(
        hasPermission,
        "integrations:execute",
        "ctx.integrations.authenticatedRequest"
      )
      if (typeof connectorAccountId !== "string") {
        const binding = await resolveBotIntegrationBinding(pluginId, connectorAccountId)
        if ((init?.method ?? "GET").toUpperCase() !== "GET" || init?.body !== undefined) {
          throw new Error(
            "Bot binding authenticated requests are read-only; use executeAction for writes"
          )
        }
        // Raw authenticated requests stay repository-scoped: integrations
        // without a repository boundary expose the structured action broker
        // (`executeAction`) instead of arbitrary HTTP.
        if (!binding.repository) {
          throw new Error("Bot binding requests require a repository-scoped installation")
        }
        const baseUrl = (await integrationApiBaseUrl(binding.account)) ?? "https://api.github.com"
        // A path relative to the API root (`/repos/o/r/issues`, `/user`) is
        // resolved against the bound account's own deployment (ADR-0176). A
        // bot never learns which GitHub its slot points at, so this is the only
        // way one plugin works against both github.com and GitHub Enterprise.
        // The scope checks below apply to the resolved URL either way.
        const target =
          input.startsWith("/") && !input.startsWith("//")
            ? `${baseUrl.replace(/\/$/, "")}${input}`
            : input
        const url = new URL(target)
        const base = new URL(baseUrl)
        const prefix = `${base.pathname.replace(/\/$/, "")}/repos/${binding.repository}`
        const ownIdentity =
          binding.account.pluginId === "github-delivery" &&
          url.pathname === `${base.pathname.replace(/\/$/, "")}/user` &&
          !url.search &&
          !url.hash
        if (
          url.origin !== base.origin ||
          url.username ||
          url.password ||
          !(
            ownIdentity ||
            url.pathname.toLowerCase() === prefix ||
            url.pathname.toLowerCase().startsWith(`${prefix}/`)
          ) ||
          /%2f|%5c|%2e|\\/i.test(url.pathname)
        ) {
          throw new Error("Bot binding request is outside its repository scope")
        }
        // An installation token cannot ask `/user`. The identity an App
        // account posts as is its bot user, which the host resolved with the
        // App's own key; answering it here lets a Bot recognise its output
        // the same way on either kind of account.
        if (ownIdentity && binding.account.providerId === "github-app") {
          const identity = await githubAppIdentity(binding.account.authSessionId)
          return {
            status: 200,
            headers: {},
            data: { login: identity.login, id: identity.id } as T,
          }
        }
        const response = await authenticatedIntegrationRequest<T>(
          binding.account.pluginId,
          binding.account.id,
          target,
          init,
          credentialContext,
          {
            pluginId: binding.account.pluginId,
            integrationAccountId: binding.account.id,
            binding: { pluginId, ref: connectorAccountId },
          }
        )
        if (!ownIdentity) return response
        const identity = response.data as { login?: unknown; id?: unknown } | null
        return {
          ...response,
          data: {
            ...(typeof identity?.login === "string" ? { login: identity.login } : {}),
            ...(typeof identity?.id === "number" ? { id: identity.id } : {}),
          } as T,
        }
      }
      const account = await getIntegrationAccount(pluginId, connectorAccountId)
      if (!account) throw new Error(`Integration account "${connectorAccountId}" was not found`)
      return authenticatedIntegrationRequest<T>(
        pluginId,
        connectorAccountId,
        input,
        init,
        credentialContext
      )
    },
    async getIngressPublicUrl(subscriptionId) {
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.getIngressPublicUrl")
      const subscription = (await listIntegrationSubscriptions(pluginId)).find(
        (candidate) => candidate.id === subscriptionId
      )
      if (!subscription) return undefined
      const endpoint = await getIntegrationIngressEndpoint(pluginId, subscription.accountId)
      if (!endpoint) return undefined
      const { getIntegrationIngressPublicUrl } = await import("@/lib/integrations/ingress-client")
      return getIntegrationIngressPublicUrl(endpoint.routeId)
    },
    async listIngressDeadletters(connectorAccountId) {
      requirePermission(
        hasPermission,
        "integrations:read",
        "ctx.integrations.listIngressDeadletters"
      )
      const { listIntegrationIngressDeadletters } =
        await import("@/lib/integrations/ingress-client")
      return listIntegrationIngressDeadletters(pluginId, connectorAccountId)
    },
    async getIngressDeadletter(connectorAccountId, routeId, deliveryId) {
      requirePermission(hasPermission, "integrations:read", "ctx.integrations.getIngressDeadletter")
      const { getIntegrationIngressDeadletter } = await import("@/lib/integrations/ingress-client")
      return getIntegrationIngressDeadletter(pluginId, connectorAccountId, routeId, deliveryId)
    },
    async requeueIngressDeadletter(connectorAccountId, routeId, deliveryId) {
      requirePermission(
        hasPermission,
        "integrations:manage",
        "ctx.integrations.requeueIngressDeadletter"
      )
      const { requeueIntegrationIngressDeadletter } =
        await import("@/lib/integrations/ingress-client")
      return requeueIntegrationIngressDeadletter(pluginId, connectorAccountId, routeId, deliveryId)
    },
  }
  const outbound = new Set([
    "authenticatedRequest",
    "listResources",
    "checkAccountHealth",
    "executeAction",
  ])
  return new Proxy(api, {
    get(target, prop, receiver) {
      const method: unknown = Reflect.get(target, prop, receiver)
      if (typeof method !== "function" || !outbound.has(String(prop))) return method
      return (...args: unknown[]) =>
        invokeEgressMethod(
          instanceContext(),
          method as (...args: unknown[]) => unknown,
          target,
          args,
          pluginId
        )
    },
  })
}
