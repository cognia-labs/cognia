import type { PluginContext, PluginPermission } from "./plugin"
import type { PluginIPCCallOptions } from "./plugin-messaging"

/** JSON Schema draft-07, including boolean schemas. */
export type PluginLibrarySchema = boolean | { [keyword: string]: unknown }

export type PluginLibraryRisk = "read" | "write" | "destructive"

/**
 * Instantiation scope for a direct JavaScript library module:
 * - `"per-consumer"` (default, ADR-0226): independently evaluated per consumer activation.
 * - `"shared"`: evaluated once per provider activation generation and shared across authorized consumers.
 */
export type PluginLibraryModuleScope = "per-consumer" | "shared"

export interface PluginLibraryMethod {
  description: string
  /** Schema for the complete positional argument array. */
  inputSchema: PluginLibrarySchema
  /** Results must be JSON data; operations without a result return null. */
  outputSchema: PluginLibrarySchema
  risk: PluginLibraryRisk
  requiredPermissions: PluginPermission[]
  /** Public module-level Python function. JS providers register through IPC. */
  handler?: string
}

export interface PluginLibraryModule {
  /** Dedicated, bundled CJS factory entry relative to the provider root. */
  entry: string
  description: string
  risk: PluginLibraryRisk
  requiredPermissions: PluginPermission[]
  /** Defaults to `"per-consumer"`. `"shared"` reuses one provider-scoped instance across consumers. */
  scope?: PluginLibraryModuleScope
}

export interface PluginLibraryContract {
  rpc?: Record<string, PluginLibraryMethod>
  modules?: Record<string, PluginLibraryModule>
}

export type PluginLibraryOptionalCallResult<T> =
  { available: true; value: T } | { available: false }

/** Typed RPC proxy over a library or service contract. */
export type PluginLibraryClient<
  TMethods extends Record<string, (...args: never[]) => unknown> = Record<
    string,
    (...args: unknown[]) => unknown
  >,
> = {
  [K in keyof TMethods]: (
    ...args: Parameters<TMethods[K]>
  ) => Promise<Awaited<ReturnType<TMethods[K]>>>
}

export interface PluginLibrariesAPI {
  /** Return one module instance (independent per consumer by default, or provider-shared when declared). */
  importModule<T extends Record<string, unknown> = Record<string, unknown>>(
    providerId: string,
    moduleName: string
  ): Promise<T>
  /**
   * Import a library module from either a required or optional dependency.
   * Resolves `undefined` when an optional provider is missing or inactive.
   */
  tryImportModule<T extends Record<string, unknown> = Record<string, unknown>>(
    providerId: string,
    moduleName: string
  ): Promise<T | undefined>
  /** Invoke a declared library RPC method on a required dependency. */
  call<T = unknown>(
    providerId: string,
    method: string,
    args?: unknown[],
    options?: PluginIPCCallOptions
  ): Promise<T>
  /**
   * Invoke a declared library RPC method on a required or optional dependency.
   * Resolves `{ available: false }` when an optional provider is missing or inactive.
   */
  tryCall<T = unknown>(
    providerId: string,
    method: string,
    args?: unknown[],
    options?: PluginIPCCallOptions
  ): Promise<PluginLibraryOptionalCallResult<T>>
  /** Stream results from an exposed streaming RPC method on a required dependency. */
  callStream<T = unknown>(
    providerId: string,
    method: string,
    args?: unknown[],
    options?: PluginIPCCallOptions
  ): AsyncIterable<T>
  /** Create a typed RPC client proxy bound to a required dependency's library methods. */
  createClient<
    TMethods extends Record<string, (...args: never[]) => unknown> = Record<
      string,
      (...args: unknown[]) => unknown
    >,
  >(
    providerId: string,
    options?: PluginIPCCallOptions
  ): PluginLibraryClient<TMethods>
}

export interface PluginLibraryModuleInstance<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  exports: T
  dispose?: () => void | Promise<void>
}

/** Receives the consumer context by default. A shared module uses the provider context and lifetime. */
export type PluginLibraryModuleFactory<
  T extends Record<string, unknown> = Record<string, unknown>,
> = (ctx: PluginContext) => PluginLibraryModuleInstance<T> | Promise<PluginLibraryModuleInstance<T>>
