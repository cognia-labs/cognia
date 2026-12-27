/**
 * Diagnostic target expansion across credentials, endpoints, and models.
 *
 * Resolves the connection, price and worst-case cost of each
 * `(credential, endpoint, model)` combination before a job starts.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { ProviderDiagnosticCapability } from "@cognia/provider-types"
import {
  findCustomProvider,
  resolveModelMetadata,
} from "@cognia/provider-routing/provider-model-catalog"
import { isLocalProvider } from "@cognia/provider-routing/provider-state"

import { credentialAffinityOf } from "@/lib/ai/operations/credential-affinity"

import {
  PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES,
  PROVIDER_DIAGNOSTIC_MAX_OUTPUT_TOKENS,
  PROVIDER_DIAGNOSTIC_TEXT_PROMPT,
  type ProviderDiagnosticPrice,
} from "./benchmark"
import {
  credentialFingerprintOf,
  requestAddress,
  resolveDiagnosticConnection,
  sameOrigin,
  type ProviderDiagnosticConnectionDependencies,
} from "./connection"
import { ProviderDiagnosticError } from "./error"
import type { ResolvedProviderDiagnosticTarget } from "./service"

/** Selection axes and settings used to expand a provider into runnable diagnostic targets. */
export interface ResolveProviderDiagnosticTargetsInput {
  providerId: string
  modelIds: string[]
  capability: ProviderDiagnosticCapability
  /** Defaults to what a new chat signs in with. */
  credentialIds?: string[]
  /** Other addresses to test. Defaults to the one that belongs to the credential. */
  endpoints?: string[]
  appSettings: AppSettings
}

function estimatedInputTokens(capability: ProviderDiagnosticCapability): number {
  if (capability === "embedding") {
    return PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES.reduce(
      (total, value) => total + Math.ceil(value.length / 4),
      0
    )
  }
  return Math.ceil(PROVIDER_DIAGNOSTIC_TEXT_PROMPT.length / 4)
}

/** The price every other part of the app shows for this model, in USD. */
function priceOf(
  providerId: string,
  modelId: string,
  capability: ProviderDiagnosticCapability,
  settings: AppSettings
): ProviderDiagnosticPrice | undefined {
  const usd = resolveModelMetadata(providerId, modelId, settings).pricing
  const input = usd?.promptPer1M
  const output = usd?.completionPer1M ?? (capability === "embedding" ? 0 : undefined)
  if (input === undefined || output === undefined) return undefined
  return {
    inputPerMillionUsd: input,
    outputPerMillionUsd: output,
    version: `provider-model-catalog:${input}/${output}`,
  }
}

/** Whether a request to this address stays on the device or its network. */
function staysLocal(providerId: string, endpoint: string, settings: AppSettings): boolean {
  const custom = findCustomProvider(providerId, settings)
  return isLocalProvider(
    providerId,
    custom
      ? { customProviders: [{ ...custom, baseURL: endpoint }] }
      : {
          providerSettings: {
            [providerId]: { providerId, enabled: true, defaultModel: "", baseURL: endpoint },
          },
        }
  )
}

/**
 * Expand a provider selection into runnable diagnostic targets with resolved
 * credentials and cost bounds.
 *
 * An address the credential was not entered for gets no credential: a free
 * probe then only says whether it answers, and anything else is refused.
 */
export async function resolveProviderDiagnosticTargets(
  input: ResolveProviderDiagnosticTargetsInput,
  dependencies: ProviderDiagnosticConnectionDependencies = {}
): Promise<ResolvedProviderDiagnosticTarget[]> {
  const { providerId, capability, appSettings } = input
  const targets: ResolvedProviderDiagnosticTarget[] = []

  for (const credentialId of input.credentialIds?.length ? input.credentialIds : ["chat"]) {
    const connection = await resolveDiagnosticConnection(
      providerId,
      credentialId,
      appSettings,
      dependencies
    )
    // A probe asks for the model list; it says nothing about one model.
    const models =
      capability === "probe"
        ? [undefined]
        : input.modelIds.length > 0
          ? input.modelIds
          : connection.defaultModel
            ? [connection.defaultModel]
            : []
    if (models.length === 0) {
      throw new ProviderDiagnosticError(
        "no-model",
        `Provider ${providerId} has no diagnostic model`
      )
    }
    const endpoints = input.endpoints?.length
      ? input.endpoints.map((endpoint) => requestAddress(providerId, endpoint))
      : [connection.endpoint]

    for (const endpoint of endpoints) {
      const withoutKey = connection.holdsSecret && !sameOrigin(endpoint, connection.endpoint)
      if (withoutKey && capability !== "probe") {
        throw new ProviderDiagnosticError(
          "key-for-other-address",
          `The key of provider ${providerId} was not entered for ${endpoint}`,
          { address: connection.endpoint }
        )
      }
      const credentialFingerprint = withoutKey
        ? credentialFingerprintOf(providerId, {})
        : connection.credentialFingerprint
      for (const modelId of models) {
        const price = modelId ? priceOf(providerId, modelId, capability, appSettings) : undefined
        const free =
          capability === "probe" || (!price && staysLocal(providerId, endpoint, appSettings))
        const estimatedMaxCostUsd = free
          ? 0
          : price &&
            (estimatedInputTokens(capability) * price.inputPerMillionUsd +
              (capability === "text-generation" ? PROVIDER_DIAGNOSTIC_MAX_OUTPUT_TOKENS : 0) *
                price.outputPerMillionUsd) /
              1_000_000
        targets.push({
          // Paired devices receive the id and must not learn the address from it.
          id: [
            providerId,
            capability,
            modelId ?? "",
            credentialFingerprint,
            credentialAffinityOf(endpoint),
          ].join(":"),
          providerId,
          modelId,
          credentialId,
          credentialFingerprint,
          endpoint,
          capability,
          credentials: withoutKey
            ? { protocol: connection.credentials.protocol, baseURL: endpoint }
            : { ...connection.credentials, baseURL: endpoint },
          ...(withoutKey ? { withoutKey } : {}),
          protocolAdapterSpec: connection.protocolAdapterSpec,
          price,
          estimatedMaxCostUsd,
          billable: estimatedMaxCostUsd !== 0,
        })
      }
    }
  }
  return targets
}
