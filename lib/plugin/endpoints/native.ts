/**
 * The Host's own door to the endpoint records (ADR-0279,
 * `crates/cognia-plugin-runtime/src/endpoints.rs`).
 *
 * Only Host code calls this. A plugin goes through `ctx.endpoints`, which the
 * native layer checks against these records.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginEndpointDef } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"
import type { ExternalServiceRisk } from "@cognia/plugin-contract/types/external-service"
import { invokePluginHost } from "@/lib/plugin/core/transport"

export type EndpointTarget =
  | { kind: "program"; entryPath: string }
  | { kind: "http"; origin: string }
  | { kind: "mcp"; url: string }

/** What the user agreed to, with the state it is in now. */
export interface EndpointGrant {
  id: string
  pluginId: string
  declarationId: string
  target: EndpointTarget
  label: string
  addedAt: string
  state: "ready" | "needs-confirmation" | "missing"
  /** Paths that come from this endpoint are paths of this machine. */
  isThisHost: boolean
}

export interface EndpointCandidate {
  target: EndpointTarget
  /** The program that listens on a suggested port. */
  process?: string
}

/** Why an address or a path that the user typed cannot be used. */
export type EndpointRefusal =
  | "not-absolute"
  | "not-a-program"
  | "not-a-url"
  | "credentials-in-url"
  | "https-required"
  | "metadata-address"

export type EndpointCheck =
  | { outcome: "usable"; target: EndpointTarget; isThisHost: boolean }
  | { outcome: "refused"; reason: EndpointRefusal }

export type EndpointHostPlatform = "macos" | "linux" | "windows"

function call<T>(op: string, request: Record<string, unknown> = {}): Promise<T> {
  return invokePluginHost<T>("plugin_endpoint_host", { request: { op, ...request } })
}

/** The path or address of a target, for display and for comparing. */
export function endpointTargetText(target: EndpointTarget): string {
  switch (target.kind) {
    case "program":
      return target.entryPath
    case "http":
      return target.origin
    case "mcp":
      return target.url
  }
}

/** What hands the plugin's declarations to the native layer. */
export function endpointDeclareRequest(
  pluginId: string,
  manifest: Pick<PluginManifest, "endpoints" | "requires">
): { op: "declare"; pluginId: string; endpoints: PluginEndpointDef[]; binaries: unknown[] } {
  return {
    op: "declare",
    pluginId,
    endpoints: manifest.endpoints ?? [],
    binaries: manifest.requires?.binaries ?? [],
  }
}

/**
 * Declare again for a plugin that is suspended. The native layer forgets the
 * declarations of a plugin that does not run, and its endpoints are still shown.
 */
export function declareEndpoints(
  pluginId: string,
  manifest: Pick<PluginManifest, "endpoints" | "requires">
): Promise<void> {
  const { op, ...request } = endpointDeclareRequest(pluginId, manifest)
  return call(op, request)
}

export function endpointHostPlatform(): Promise<EndpointHostPlatform> {
  return call("platform")
}

/** Look for programs and listening ports. Nothing is started or contacted. */
export function findEndpointCandidates(
  pluginId: string,
  declarationId: string
): Promise<EndpointCandidate[]> {
  return call("candidates", { pluginId, declarationId })
}

/** Check what the user typed, without starting it or connecting to it. */
export function checkEndpointTarget(
  pluginId: string,
  declarationId: string,
  value: string
): Promise<EndpointCheck> {
  return call("check", { pluginId, declarationId, value })
}

/** The user's endpoints of one plugin, or of every plugin that is loaded. */
export function listEndpointGrants(pluginId?: string): Promise<EndpointGrant[]> {
  return call("grants", pluginId === undefined ? {} : { pluginId })
}

/** Only an answer of the user may lead here. */
export function grantEndpoint(request: {
  pluginId: string
  declarationId: string
  target: EndpointTarget
  label?: string
  /** Confirm this endpoint again. It keeps its id and its sign-in. */
  replaces?: string
  expectedAccountId?: string
}): Promise<Omit<EndpointGrant, "state" | "isThisHost">> {
  return call("grant", request)
}

export function removeEndpointGrant(pluginId: string, endpointId: string): Promise<void> {
  return call<unknown>("remove", { pluginId, endpointId }).then(() => undefined)
}

/** Allow calls up to this risk until the action ends. */
export function beginEndpointAction(
  pluginId: string,
  endpointId: string,
  risk: ExternalServiceRisk
): Promise<string> {
  return call("begin-action", { pluginId, endpointId, risk })
}

export function endEndpointAction(actionRunId: string): Promise<void> {
  return call("end-action", { actionRunId })
}

/** The real paths, `null` for one that does not exist. In the given order. */
export function canonicalizePaths(paths: readonly string[]): Promise<Array<string | null>> {
  return paths.length === 0 ? Promise.resolve([]) : call("canonicalize", { paths })
}
