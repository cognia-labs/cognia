import type { PluginContext } from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  PluginLibraryClient,
  PluginLibraryContract,
  PluginLibraryMethod,
  PluginLibraryModule,
  PluginLibraryModuleFactory,
} from "@cognia/plugin-contract/types/plugin/plugin-library"
import type { PluginIPCCallOptions } from "@cognia/plugin-contract/types/plugin/plugin-messaging"

/**
 * Type-safe identity helper for a dedicated `.cjs` library module factory
 * (ADR-0226). Export its result as `export default defineLibraryModule(...)`.
 */
export function defineLibraryModule<T extends Record<string, unknown>>(
  factory: PluginLibraryModuleFactory<T>
): PluginLibraryModuleFactory<T> {
  return factory
}

/** Type-safe identity helper for declaring a single library RPC method contract. */
export function defineLibraryRpcMethod<T extends PluginLibraryMethod>(method: T): T {
  return method
}

/** Type-safe identity helper for declaring a single library JS module contract. */
export function defineLibraryModuleSpec<T extends PluginLibraryModule>(spec: T): T {
  return spec
}

/** Type-safe identity helper for a plugin's `library` manifest contract block. */
export function defineLibraryContract<T extends PluginLibraryContract>(contract: T): T {
  return contract
}

/**
 * Create a typed RPC client proxy against either a direct dependency plugin ID
 * (`mode: "dependency"`, default) or a declared service interface (`mode: "service"`).
 */
export function createTypedLibraryClient<
  TMethods extends Record<string, (...args: never[]) => unknown>,
>(
  ctx: Pick<PluginContext, "libraries" | "services">,
  target: string,
  mode: "dependency" | "service" = "dependency",
  options?: PluginIPCCallOptions
): PluginLibraryClient<TMethods> {
  return mode === "service"
    ? ctx.services.createClient<TMethods>(target, options)
    : ctx.libraries.createClient<TMethods>(target, options)
}
