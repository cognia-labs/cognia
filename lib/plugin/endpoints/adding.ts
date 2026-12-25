/**
 * Adding, confirming again and removing an endpoint (ADR-0279), on the Host.
 *
 * The device that asks may be another one. It never sends back a path or an
 * address to store: it answers with the one-time token of a target that this
 * Host has looked up or checked, so what the user read is what is stored.
 */

import { nanoid } from "nanoid"
import type { ExternalServiceRisk } from "@cognia/plugin-contract/types/external-service"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginEndpointDef } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"
import { resolvePluginI18nText } from "@cognia/plugin-contract/lib/plugin/i18n/config-schema-text"
import { localizedPluginName } from "@/lib/plugin/i18n/manifest-text"
import { getPluginRuntimeAccountId } from "@/lib/plugin/security/account-runtime-gate"
import { usePluginStore } from "@/stores/plugin-runtime"

import {
  checkEndpointTarget,
  declareEndpoints,
  endpointTargetText,
  findEndpointCandidates,
  grantEndpoint,
  listEndpointGrants,
  removeEndpointGrant,
  type EndpointGrant,
  type EndpointRefusal,
  type EndpointTarget,
} from "./native"
import { noteSignInNeeded, signOutOfEndpoint } from "./sign-in"

export const ADD_TOKEN_TTL_MS = 5 * 60_000
const MAX_PENDING = 64

/** What the plugin gets, as the dialog lists it. */
export type EndpointAccess =
  | { kind: "program" }
  | { kind: "http"; requests: { method: string; path: string; risk: ExternalServiceRisk }[] }
  | { kind: "mcp"; tools: { name: string; risk: ExternalServiceRisk }[]; scopes: string[] }

export interface EndpointChoice {
  token: string
  /** The path or address, exactly as it will be stored. */
  target: string
  /** The program that listens there. */
  process?: string
  isThisHost: boolean
}

export interface PreparedEndpoint {
  pluginId: string
  pluginName: string
  declarationId: string
  label: string
  access: EndpointAccess
  choices: EndpointChoice[]
  /** Why the typed value cannot be used. */
  refused?: EndpointRefusal
  /** Confirming again: what the user had agreed to. */
  previous?: { target: string; sameTarget: boolean }
}

interface PendingChoice {
  deviceId: string
  accountId: string | null
  pluginId: string
  declarationId: string
  target: EndpointTarget
  replaces?: string
  expiresAt: number
}

const pending = new Map<string, PendingChoice>()

export class EndpointAddingError extends Error {
  constructor(readonly code: "gone" | "expired") {
    super(code === "gone" ? "the plugin or endpoint is gone" : "the question is no longer open")
    this.name = "EndpointAddingError"
  }
}

export function __resetPendingEndpointsForTesting(): void {
  pending.clear()
}

/** An enabled plugin. A suspended one counts, it wakes when it is needed. */
export function endpointPlugin(pluginId: string): PluginManifest | undefined {
  const plugin = usePluginStore.getState().plugins[pluginId]
  return plugin?.status === "enabled" || plugin?.status === "suspended"
    ? plugin.manifest
    : undefined
}

function accessOf(def: PluginEndpointDef): EndpointAccess {
  switch (def.kind) {
    case "program":
      return { kind: "program" }
    case "http":
      return { kind: "http", requests: def.requests }
    case "mcp":
      return { kind: "mcp", tools: def.tools, scopes: def.scopes ?? [] }
  }
}

function offer(choice: Omit<PendingChoice, "expiresAt" | "accountId">): string {
  const now = Date.now()
  for (const [token, { expiresAt }] of pending) if (expiresAt <= now) pending.delete(token)
  // Oldest first: a Map keeps the order of insertion.
  for (const token of pending.keys()) {
    if (pending.size < MAX_PENDING) break
    pending.delete(token)
  }
  const token = nanoid(32)
  pending.set(token, {
    ...choice,
    accountId: getPluginRuntimeAccountId(),
    expiresAt: now + ADD_TOKEN_TTL_MS,
  })
  return token
}

/**
 * Find what can be added, or check what the user typed. Nothing is started and
 * nothing is contacted.
 */
export async function prepareEndpoint(request: {
  pluginId: string
  declarationId: string
  /** A path or an address that the user typed. */
  value?: string
  /** Confirm this endpoint again, or give it another target. */
  replaces?: string
  deviceId: string
  locale: string
}): Promise<PreparedEndpoint> {
  const { pluginId, declarationId, replaces, deviceId } = request
  const manifest = endpointPlugin(pluginId)
  const def = manifest?.endpoints?.find(({ id }) => id === declarationId)
  if (!manifest || !def) throw new EndpointAddingError("gone")
  await declareEndpoints(pluginId, manifest)

  const existing = replaces
    ? (await listEndpointGrants(pluginId)).find(({ id }) => id === replaces)
    : undefined
  if (replaces && existing?.declarationId !== declarationId) throw new EndpointAddingError("gone")

  const prepared: PreparedEndpoint = {
    pluginId,
    pluginName: localizedPluginName(manifest, request.locale),
    declarationId,
    label: resolvePluginI18nText(def.label, def.labelKey, manifest.i18n, request.locale),
    access: accessOf(def),
    choices: [],
  }
  const add = (target: EndpointTarget, isThisHost: boolean, process?: string) => {
    const text = endpointTargetText(target)
    if (prepared.choices.some((choice) => choice.target === text)) return
    prepared.choices.push({
      token: offer({
        deviceId,
        pluginId,
        declarationId,
        target,
        ...(replaces ? { replaces } : {}),
      }),
      target: text,
      isThisHost,
      ...(process ? { process } : {}),
    })
  }

  const check = async (value: string) => {
    const checked = await checkEndpointTarget(pluginId, declarationId, value)
    if (checked.outcome === "usable") add(checked.target, checked.isThisHost)
    return checked
  }

  const typed = request.value?.trim()
  if (typed) {
    const checked = await check(typed)
    if (checked.outcome === "refused") prepared.refused = checked.reason
  } else {
    // The one from before comes first, when it can still be used.
    if (existing) await check(endpointTargetText(existing.target))
    for (const { target, process } of await findEndpointCandidates(pluginId, declarationId)) {
      add(target, true, process)
    }
  }
  if (existing) {
    const target = endpointTargetText(existing.target)
    prepared.previous = { target, sameTarget: prepared.choices[0]?.target === target }
  }
  return prepared
}

/** The user agreed to one of the choices. */
export async function confirmEndpoint(request: {
  token: string
  label?: string
  deviceId: string
}): Promise<{ pluginId: string; endpointId: string; kind: EndpointTarget["kind"] }> {
  const choice = pending.get(request.token)
  if (
    !choice ||
    choice.deviceId !== request.deviceId ||
    choice.expiresAt <= Date.now() ||
    choice.accountId !== getPluginRuntimeAccountId()
  ) {
    throw new EndpointAddingError("expired")
  }
  pending.delete(request.token)
  const grant = await grantEndpoint({
    pluginId: choice.pluginId,
    declarationId: choice.declarationId,
    target: choice.target,
    ...(request.label?.trim() ? { label: request.label.trim() } : {}),
    ...(choice.replaces ? { replaces: choice.replaces } : {}),
    ...(choice.accountId ? { expectedAccountId: choice.accountId } : {}),
  })
  noteSignInNeeded(grant.id, false)
  return { pluginId: choice.pluginId, endpointId: grant.id, kind: grant.target.kind }
}

/** Find an endpoint of a plugin that is still there. */
export async function findEndpoint(
  pluginId: string,
  endpointId: string
): Promise<EndpointGrant | undefined> {
  return (await listEndpointGrants(pluginId)).find(({ id }) => id === endpointId)
}

/** Forget an endpoint, with its sign-in. */
export async function removeEndpoint(pluginId: string, endpointId: string): Promise<void> {
  const grant = await findEndpoint(pluginId, endpointId)
  if (grant?.target.kind === "mcp") {
    // The server may be off. What this Host keeps goes either way.
    if (grant.state === "ready") await signOutOfEndpoint(pluginId, endpointId).catch(() => {})
    const { defaultMcpRuntimeGateway } = await import("@/lib/mcp/runtime-gateway")
    const { endpointServerId } = await import("./call-tool")
    await defaultMcpRuntimeGateway.closeServer(endpointServerId(endpointId))
  }
  await removeEndpointGrant(pluginId, endpointId)
  noteSignInNeeded(endpointId, false)
}
