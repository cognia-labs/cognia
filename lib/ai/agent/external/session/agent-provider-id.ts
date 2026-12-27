/**
 * The provider id an external agent's own models are grouped under.
 *
 * Reserved rather than borrowed: it has to be distinguishable from every real
 * provider so a picker can route the write to the agent instead of to a
 * session override, and it must never collide with a `customProviders` entry.
 *
 * A session row stamped with it is read by the SEND path too. A model chosen
 * from an agent's list is that agent's word, not a provider's, and the marker is
 * the only thing that says so once the row has been persisted.
 *
 * This file imports nothing, because the plain model list needs the marker and
 * the agent stack imports that list.
 */
export const EXTERNAL_AGENT_PROVIDER_ID = "cognia:external-agent"

/** Persisted marker for a model chosen from one specific external agent. */
export function externalAgentProviderId(agentId: string): string {
  return `${EXTERNAL_AGENT_PROVIDER_ID}:${encodeURIComponent(agentId)}`
}

export function isExternalAgentProviderId(providerId: string | undefined): boolean {
  return (
    providerId === EXTERNAL_AGENT_PROVIDER_ID ||
    providerId?.startsWith(`${EXTERNAL_AGENT_PROVIDER_ID}:`) === true
  )
}

/** `null` also covers the legacy unscoped marker, which is unsafe to replay. */
export function externalAgentIdFromProviderId(providerId: string | undefined): string | null {
  const prefix = `${EXTERNAL_AGENT_PROVIDER_ID}:`
  if (!providerId?.startsWith(prefix)) return null
  try {
    return decodeURIComponent(providerId.slice(prefix.length)) || null
  } catch {
    return null
  }
}
