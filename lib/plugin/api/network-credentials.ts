import { createCredentialEchoMask } from "@cognia/redact"
import {
  isCredentialKey,
  isHostCredentialSnapshot,
  isPluginCredentialRef,
  type PluginNetworkEgressOutput,
} from "./plugin-pii-gate"

/**
 * Resolve only after the caller's PII and destination checks. Kept separate
 * from the pure gate so the same final boundary serves every network transport.
 */
export async function resolveNetworkCredentials(
  input: PluginNetworkEgressOutput,
  readSecret: (key: string) => Promise<string | null>
) {
  const secrets = new Set<string>()
  const resolveValue = async (value: unknown, key?: string): Promise<unknown> => {
    if (isPluginCredentialRef(value)) {
      if (!isHostCredentialSnapshot(value)) {
        throw new Error("Network credential reference must be a host-created snapshot")
      }
      if (!key || !isCredentialKey(key)) {
        throw new Error("Network credential reference is only valid in a credential field")
      }
      const { $secretRef, prefix = "" } = value
      let secret: string | null
      try {
        secret = await readSecret($secretRef)
      } catch {
        // Store/gateway errors may include private material; never forward them.
        throw new Error(
          "Network credential reference could not be read from this plugin's secret store"
        )
      }
      if (typeof secret !== "string" || !secret.length) {
        throw new Error(
          "Network credential reference secret not found in this plugin's secret store"
        )
      }
      // Short matches corrupt ordinary text and arbitrary binary payloads.
      if (secret.length >= 8) {
        secrets.add(secret)
        secrets.add(prefix + secret)
      }
      return prefix + secret
    }
    if (Array.isArray(value)) return Promise.all(value.map((entry) => resolveValue(entry)))
    if (value && typeof value === "object") {
      return Object.fromEntries(
        await Promise.all(
          Object.entries(value).map(async ([name, entry]) => [
            name,
            await resolveValue(entry, name),
          ])
        )
      )
    }
    return value
  }
  const resolveFields = async (fields: PluginNetworkEgressOutput["headers"]) =>
    fields
      ? (Object.fromEntries(
          await Promise.all(
            Object.entries(fields).map(async ([key, value]) => [
              key,
              (await resolveValue(value, key)) as string,
            ])
          )
        ) as Record<string, string>)
      : undefined

  const headers = await resolveFields(input.headers)
  const query = await resolveFields(input.query)
  let url = input.url
  if (query && Object.keys(query).length) {
    const parsed = new URL(url)
    for (const [key, value] of Object.entries(query)) parsed.searchParams.append(key, value)
    url = parsed.toString()
  }
  let body = input.body
  // JSON cannot carry the brand. String bodies have already been inspected
  // by the gate and must never be interpreted as credential references.
  if (body !== undefined && typeof body !== "string") {
    body = await resolveValue(body)
  }

  return {
    url,
    headers,
    body,
    dispatch: createCredentialEchoMask(secrets).dispatch,
  }
}
