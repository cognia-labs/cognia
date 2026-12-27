/**
 * Which address a provider's run uses, and which secrets may go there.
 *
 * Every config layer may set the address and supply a key or a token
 * (`./load`). They are not merged field by field, because a secret belongs to
 * the address it was entered for:
 *
 *   - The strongest layer that names an address sets it.
 *   - A secret kept with an address goes to that server only. Where that is the
 *     address in effect it is used, over secrets kept without one: a key from
 *     the shell does not replace the relay's own key in `config.json`.
 *   - A secret kept without an address goes to whichever is in effect, with one
 *     exception. The person's own never goes to a server that a project's
 *     config chose; such an address is served by the project's or the shell's.
 *   - Claude's subscription token goes to Anthropic only.
 *   - An account chosen by name is the secret to use, over every other layer's.
 *     When it may not go to the address in effect the run is refused, like for
 *     an account that is not stored.
 */

import {
  isVendorEndpoint,
  sameProviderServer,
} from "@cognia/provider-core/providers/endpoint-origin"

import { describeAccountChoice } from "./provider-accounts"
import type { ProviderAccountSelection, ResolvedProviderConfig } from "./schema"

/** Where one model-provider secret comes from. */
export interface ProviderCredentialSource {
  layer: "user-config" | "credentials" | "project-config" | "env"
  kind: "apiKey" | "authToken"
  /** The file path or environment variable name. */
  origin: string
  /** For a stored secret: its account, and what chose it. */
  account?: ProviderAccountSelection
  /** Set when the secret is not used, because it was not entered for this address. */
  withheldFrom?: string
}

export interface LayerSecret extends Omit<ProviderCredentialSource, "withheldFrom"> {
  secret: string
  /** The address it was entered for: `null` for the provider's own, absent when nothing says. */
  address?: string | null
  headers?: Record<string, string>
  /** The account was asked for by name. */
  named?: boolean
}

export interface ConnectionLayer {
  /** The address this layer sets: `null` for the provider's own, absent when it sets none. */
  address?: string | null
  /** The address was chosen by the project, not by the person. */
  project?: boolean
  secrets: LayerSecret[]
}

export interface ProviderConnection {
  /** What a run sends: the address and the secrets for it. */
  connection: Pick<ResolvedProviderConfig, "baseURL" | "apiKey" | "authToken" | "headers">
  /** The stored account that supplies one of those secrets. */
  account?: ProviderAccountSelection
  /**
   * Every secret that could be used, weakest first, after the ones withheld:
   * for each kind, the last that is not withheld is the one a run uses.
   */
  sources: ProviderCredentialSource[]
}

/** Join one provider's layers, weakest first. */
export function resolveProviderConnection(
  providerId: string,
  layers: readonly ConnectionLayer[]
): ProviderConnection {
  const addressed = layers.filter((layer) => layer.address !== undefined).at(-1)
  const baseURL = addressed?.address ?? undefined

  const mayGoThere = (secret: LayerSecret): boolean => {
    if (providerId === "anthropic" && secret.kind === "authToken")
      return isVendorEndpoint(providerId, baseURL)
    if (secret.address !== undefined)
      return sameProviderServer(providerId, secret.address ?? undefined, baseURL)
    const personal = secret.layer === "user-config" || secret.layer === "credentials"
    return !(personal && addressed?.project) || isVendorEndpoint(providerId, baseURL)
  }

  const all = layers.flatMap((layer) => layer.secrets)
  const named = all.filter((secret) => secret.named)
  const refused = named.some(mayGoThere) ? undefined : named[0]
  if (refused)
    throw new Error(
      `provider "${providerId}": the stored account "${refused.account?.name}" ` +
        `(${describeAccountChoice(refused.account!)}) was not saved for ${baseURL}, ` +
        `the address this run uses.` +
        (refused.address === undefined
          ? ` If it belongs there, set that address in your own config: ` +
            `cognia-agent config set providers.${providerId}.baseURL ${baseURL}`
          : "")
    )
  const allowed = all.filter(mayGoThere)
  const unnamed = allowed.filter((secret) => !secret.named)
  const keptThere = unnamed.filter((secret) => secret.address)
  const used = [
    ...(keptThere.length ? keptThere : unnamed),
    ...allowed.filter((secret) => secret.named),
  ]
  const last = (kind: LayerSecret["kind"]) => used.filter((secret) => secret.kind === kind).at(-1)
  const key = last("apiKey")
  const token = last("authToken")
  const account = key?.account ?? token?.account

  return {
    connection: {
      ...(baseURL ? { baseURL } : {}),
      ...(key ? { apiKey: key.secret } : {}),
      ...(key?.headers ? { headers: key.headers } : {}),
      ...(token ? { authToken: token.secret } : {}),
    },
    ...(account ? { account } : {}),
    sources: [
      ...all
        .filter((secret) => !mayGoThere(secret))
        .map((secret) => ({
          ...sourceOf(secret),
          withheldFrom: baseURL ?? "the provider's own address",
        })),
      ...used.map(sourceOf),
    ],
  }
}

function sourceOf(secret: LayerSecret): ProviderCredentialSource {
  const { layer, kind, origin, account } = secret
  return { layer, kind, origin, ...(account ? { account } : {}) }
}
