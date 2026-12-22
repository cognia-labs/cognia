/**
 * "Test connection": run a plugin's declared config check against values the
 * person has not saved yet (`manifest.configTest`).
 *
 * The host resolves the candidate the way the plugin would read it once saved
 * (secrets the person did not retype come back from the keychain, the
 * person's `$ENV:` references resolve), validates it against the schema,
 * wakes the plugin if it is lazily activated, then runs the declared command
 * on that plugin only with the candidate in
 * `PluginCommandContext.configCandidate` and an abort signal that fires at the
 * declared timeout. Nothing is saved, and the candidate never reaches the row,
 * the store or any log.
 *
 * Every outcome is a result, not an exception, so the settings page can show
 * it: the plugin's verdict (`ok` with its `message`), or a `code` for a check
 * that produced none (it timed out, threw, declined, the plugin is not
 * running, the candidate failed the schema). Only a call that cannot be made
 * at all throws: an unknown plugin, or one without `configTest`.
 */

import { getPlugin } from "@/lib/db/plugins"
import { usePluginStore } from "@/stores/plugin-runtime"
import type {
  PluginCommandResult,
  PluginManifest,
} from "@cognia/plugin-contract/types/plugin/index"

import { CONFIG_TEST_TIMEOUT_MS, validatePluginConfig } from "./basic-validation"
import { resolvePluginConfigCandidate } from "./config-references"
import { PluginSettingsError } from "./plugin-settings-error"
import { loadPluginUserOverrides } from "./plugin-user-overrides"

/** Why a test produced no verdict of the plugin's own. */
export type PluginConfigTestFailureCode =
  /** The plugin did not answer within the declared timeout. */
  | "timeout"
  /** The handler threw; `message` carries its error message. */
  | "error"
  /** The plugin is running but its handler declined the command. */
  | "unhandled"
  /** The plugin is not running and could not be woken (disabled, failed to load). */
  | "unavailable"
  /** The candidate fails the plugin's config schema; see `invalidFields`. */
  | "invalid-config"

export interface PluginConfigTestResult {
  ok: boolean
  /** The plugin's own explanation, or the error message for `code: "error"`. */
  message?: string
  /** Wall-clock ms when the check finished. */
  checkedAt: number
  /** Present when the check gave no verdict of its own. */
  code?: PluginConfigTestFailureCode
  /** For `invalid-config`: the schema paths that failed. */
  invalidFields?: string[]
  /**
   * Fields the person referenced (`$KEYCHAIN` with nothing stored, an unset
   * `$ENV:` variable) that went to the plugin empty.
   */
  unresolvedFields?: string[][]
}

/** What the test needs from the plugin runtime. Injectable for tests. */
export interface PluginConfigTestRuntime {
  /** Wake a lazily activated plugin for `onCommand:<pluginId>.<command>`. */
  activate(pluginId: string, commandId: string): Promise<void>
  invoke(
    pluginId: string,
    command: string,
    context: { signal: AbortSignal; configCandidate: Record<string, unknown> }
  ): Promise<PluginCommandResult | null>
}

const defaultRuntime: PluginConfigTestRuntime = {
  activate: async (pluginId, commandId) => {
    const { getPluginManager } = await import("./manager")
    await getPluginManager().handleActivationEvent(`onCommand:${commandId}`, {
      targetPluginId: pluginId,
    })
  },
  invoke: async (pluginId, command, context) => {
    const { getPluginManager } = await import("./manager")
    return getPluginManager().getHooksManager().invokePluginCommand(pluginId, command, [], context)
  },
}

let runtime: PluginConfigTestRuntime = defaultRuntime

/** Test-only: swap the plugin runtime (null restores). */
export function __setPluginConfigTestRuntimeForTesting(next: PluginConfigTestRuntime | null): void {
  runtime = next ?? defaultRuntime
}

class ConfigTestTimeout extends Error {
  constructor() {
    super("config test timed out")
    this.name = "ConfigTestTimeout"
  }
}

function verdictOf(result: PluginCommandResult): Pick<PluginConfigTestResult, "ok" | "message"> {
  const declared = result.payload?.ok
  return {
    ok: typeof declared === "boolean" ? declared : true,
    ...(typeof result.message === "string" && result.message ? { message: result.message } : {}),
  }
}

/**
 * Check `candidateConfig` with the plugin's declared `configTest`. Pass
 * `signal` to stop waiting (the plugin's handler is aborted too). `saved` is
 * the config the candidate was edited from: an `$ENV:` reference equal to it
 * is not one the person typed now. It defaults to the plugin's own row, which
 * is wrong for a workspace's config.
 */
export async function testPluginConfig(
  pluginId: string,
  candidateConfig: Record<string, unknown>,
  options: { signal?: AbortSignal; saved?: Record<string, unknown> } = {}
): Promise<PluginConfigTestResult> {
  const live = usePluginStore.getState().plugins[pluginId]
  const row = await getPlugin(pluginId)
  const manifest = (live?.manifest ?? row?.manifest) as PluginManifest | undefined
  if (!manifest) {
    throw new PluginSettingsError("not-installed", pluginId, `Plugin ${pluginId} is not installed`)
  }
  const declaration = manifest.configTest
  if (!declaration) {
    throw new PluginSettingsError(
      "no-config-test",
      pluginId,
      `Plugin ${pluginId} declares no configTest`
    )
  }

  const validation = validatePluginConfig(candidateConfig, manifest.configSchema)
  if (!validation.valid) {
    return {
      ok: false,
      code: "invalid-config",
      invalidFields: [...new Set(validation.errors.map((error) => error.field))],
      checkedAt: Date.now(),
    }
  }

  await loadPluginUserOverrides(pluginId)
  const { config, unresolved } = await resolvePluginConfigCandidate(
    pluginId,
    manifest,
    candidateConfig,
    options.saved ?? row?.config ?? live?.config
  )
  const finish = (result: Omit<PluginConfigTestResult, "checkedAt">): PluginConfigTestResult => ({
    ...result,
    ...(unresolved.length > 0 ? { unresolvedFields: unresolved } : {}),
    checkedAt: Date.now(),
  })

  const timeoutMs = declaration.timeoutMs ?? CONFIG_TEST_TIMEOUT_MS.default
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener("abort", onCallerAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new ConfigTestTimeout())
      reject(new ConfigTestTimeout())
    }, timeoutMs)
  })
  try {
    options.signal?.throwIfAborted()
    const commandId = `${pluginId}.${declaration.command}`
    const result = await Promise.race([
      (async () => {
        if (usePluginStore.getState().plugins[pluginId]?.status !== "enabled") {
          await runtime.activate(pluginId, commandId)
        }
        return runtime.invoke(pluginId, declaration.command, {
          signal: controller.signal,
          configCandidate: config,
        })
      })(),
      timedOut,
    ])
    if (result) return finish(verdictOf(result))
    const running = usePluginStore.getState().plugins[pluginId]?.status === "enabled"
    return finish({ ok: false, code: running ? "unhandled" : "unavailable" })
  } catch (error) {
    if (error instanceof ConfigTestTimeout) return finish({ ok: false, code: "timeout" })
    if (options.signal?.aborted) throw options.signal.reason ?? error
    return finish({
      ok: false,
      code: "error",
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener("abort", onCallerAbort)
  }
}
