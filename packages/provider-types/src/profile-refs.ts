/**
 * String forms of the profile store's references (ADR-0090), shared by the
 * desktop and the CLI worker so both sides name a deployment and a
 * credential the same way.
 *
 * A deployment is named by its `DeploymentProfile.id`, which for every
 * migrated provider is the provider id itself. The CLI worker used to
 * advertise `provider:<id>`; that prefix is accepted and dropped here so a
 * worker on an older build still matches.
 *
 * A credential is a structured {@link CredentialReference} in the store and
 * a string on the wire (execution bindings, handoff envelopes, worker
 * manifests). The string names the slot, never key material:
 *
 *   credential:<providerId>  the executing host's own key for that provider
 *   vault:<providerId>       a subscription account in the host's vault
 *   secret:<secretId>        an entry in the cognia-secrets store
 *   env:<VAR>                an environment variable on the executing host
 */

import type { CredentialReference } from "./provider-profile"

const LEGACY_DEPLOYMENT_PREFIX = "provider:"

/** A deployment reference in its canonical form, the deployment profile id. */
export function canonicalDeploymentRef(ref: string): string {
  const trimmed = ref.trim()
  return trimmed.startsWith(LEGACY_DEPLOYMENT_PREFIX)
    ? trimmed.slice(LEGACY_DEPLOYMENT_PREFIX.length)
    : trimmed
}

/** Whether two deployment references name the same deployment. */
export function sameDeploymentRef(a: string, b: string): boolean {
  return canonicalDeploymentRef(a) === canonicalDeploymentRef(b)
}

const CREDENTIAL_PREFIX: Record<CredentialReference["kind"], string> = {
  "legacy-provider-settings": "credential",
  "subscription-vault": "vault",
  "secret-store": "secret",
  env: "env",
}

/** The wire string of a stored credential reference. */
export function encodeCredentialReference(ref: CredentialReference): string {
  const prefix = CREDENTIAL_PREFIX[ref.kind]
  switch (ref.kind) {
    case "legacy-provider-settings":
    case "subscription-vault":
      return `${prefix}:${ref.providerId}`
    case "secret-store":
      return `${prefix}:${ref.secretId}`
    case "env":
      return `${prefix}:${ref.var}`
  }
}

/** Parse a credential wire string; `undefined` when it names no known slot. */
export function decodeCredentialReference(value: string): CredentialReference | undefined {
  const trimmed = value.trim()
  const colon = trimmed.indexOf(":")
  if (colon <= 0) return undefined
  const prefix = trimmed.slice(0, colon)
  const rest = trimmed.slice(colon + 1)
  if (!rest) return undefined
  switch (prefix) {
    case "credential":
      return { kind: "legacy-provider-settings", providerId: rest }
    case "vault":
      return { kind: "subscription-vault", providerId: rest }
    case "secret":
      return { kind: "secret-store", secretId: rest }
    case "env":
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(rest) ? { kind: "env", var: rest } : undefined
    default:
      return undefined
  }
}

/** A credential wire string in canonical form, or `undefined` when invalid. */
export function canonicalCredentialRef(value: string): string | undefined {
  const decoded = decodeCredentialReference(value)
  return decoded ? encodeCredentialReference(decoded) : undefined
}

/**
 * Whether two credential wire strings name the same slot. A string no slot
 * decodes from is compared as it is written, so an opaque ref still matches
 * itself.
 */
export function sameCredentialRef(a: string, b: string): boolean {
  const left = canonicalCredentialRef(a) ?? a.trim()
  return left !== "" && left === (canonicalCredentialRef(b) ?? b.trim())
}
