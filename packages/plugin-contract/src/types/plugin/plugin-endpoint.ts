/**
 * Endpoints (`manifest.endpoints`, `ctx.endpoints`, ADR-0279): a program, an
 * HTTP address or an MCP service on the user's side.
 *
 * The manifest names what the plugin wants to use and how far it may go. Where
 * that is on this machine is the user's part: they pick a path or an address in
 * a dialog of the Host, and the Host keeps it. The plugin gets an id to call,
 * never the path, the address or a token.
 */

import type { ExternalServiceRisk } from "../external-service"

export type PluginEndpointPlatform = "macos" | "linux" | "windows"

interface PluginEndpointBase {
  /** Unique in the plugin. */
  id: string
  label: string
  labelKey?: string
}

export interface PluginProgramEndpointDef extends PluginEndpointBase {
  kind: "program"
  /**
   * The program of each platform, by its name in `requires.binaries[]`. Leave a
   * platform out when the program does not exist there.
   */
  program: Partial<Record<PluginEndpointPlatform, string>>
}

export interface PluginEndpointRequestDef {
  method: "GET" | "HEAD" | "POST"
  /** Starts with `/`. `*` stands for any text, as in `networkAccess` rules. */
  path: string
  risk: ExternalServiceRisk
}

export interface PluginHttpEndpointDef extends PluginEndpointBase {
  kind: "http"
  /** Every request the plugin may send. Any other is refused. */
  requests: PluginEndpointRequestDef[]
  /**
   * Ports where such a server usually listens. When something listens there on
   * this machine, the dialog offers it. Nothing is sent to find out.
   */
  suggestedPorts?: number[]
}

export interface PluginEndpointToolDef {
  name: string
  risk: ExternalServiceRisk
}

export interface PluginMcpEndpointDef extends PluginEndpointBase {
  kind: "mcp"
  /** Every tool the plugin may call. Any other is refused. */
  tools: PluginEndpointToolDef[]
  /** OAuth scopes to ask for at sign-in. */
  scopes?: string[]
}

/** One entry of `manifest.endpoints[]`. */
export type PluginEndpointDef =
  PluginProgramEndpointDef | PluginHttpEndpointDef | PluginMcpEndpointDef

export type PluginEndpointKind = PluginEndpointDef["kind"]

/**
 * - `needs-confirmation`: the plugin now asks for more than the user agreed to.
 * - `missing`: the program is no longer where it was.
 * - `sign-in-required`: the MCP service wants the user to sign in.
 */
export type PluginEndpointState = "ready" | "needs-confirmation" | "missing" | "sign-in-required"

/** An endpoint the user added. */
export interface PluginEndpoint {
  id: string
  /** The entry of `manifest.endpoints[]` it stands for. */
  declarationId: string
  kind: PluginEndpointKind
  /** The name the user gave it. */
  label: string
  state: PluginEndpointState
}

export interface PluginEndpointCallOptions {
  /** Stops the program or the request. */
  signal?: AbortSignal
  /** 20 seconds when left out, 120 seconds at most. */
  timeoutMs?: number
  /**
   * From the action that the user started. Requests and tools above the risk
   * `read` need it, and it covers only the risk that the user confirmed.
   */
  actionRunId?: string
}

/** Codes of the errors that calls reject with, in `error.code`. */
export type PluginEndpointErrorCode =
  | "PERMISSION_DENIED"
  /** Not added by the user, or outside the declaration. */
  | "TARGET_NOT_ALLOWED"
  | "CONFIRMATION_REQUIRED"
  | "SIGN_IN_REQUIRED"
  /** The program is gone. */
  | "DEPENDENCY_MISSING"
  /** The server does not answer. */
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "OUTPUT_TRUNCATED"
  | "CANCELLED"
  /** The MCP tool ran and reported an error. `message` is its text. */
  | "TOOL_FAILED"

/** `ctx.endpoints`. Experimental. */
export interface PluginEndpointsAPI {
  /** The endpoints the user added, optionally for one declaration. */
  list(declarationId?: string): Promise<PluginEndpoint[]>
  /**
   * Opens the Host's own dialog to add one. `null` when the user declines.
   * Rejects with `NOT_SUPPORTED` on a Host without a window.
   */
  request(declarationId: string): Promise<PluginEndpoint | null>
  /**
   * Runs the program with these arguments, without a shell and without input.
   * A program that fails still resolves, with its exit code.
   */
  run(
    endpointId: string,
    args: readonly string[],
    options?: PluginEndpointCallOptions
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>
  /** Any status resolves. A redirect to another address rejects. */
  fetch(
    endpointId: string,
    path: string,
    init?: { method?: PluginEndpointRequestDef["method"]; body?: string },
    options?: PluginEndpointCallOptions
  ): Promise<{ status: number; body: string }>
  /** Rejects when the tool reports an error. */
  callTool(
    endpointId: string,
    tool: string,
    args: Record<string, unknown>,
    options?: PluginEndpointCallOptions
  ): Promise<{ structured?: unknown; text?: string }>
}
