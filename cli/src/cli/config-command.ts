/**
 * `cognia-agent config <get|set|path>` — inspect / edit the standalone config.
 */

import os from "node:os"

import {
  resolveHome,
  userConfigPath,
  credentialsPath,
  loadConfig as defaultLoadConfig,
} from "../config/load"
import {
  setAgentBackendModel as defaultSetAgentBackendModel,
  setBackendExtensionPolicy as defaultSetBackendExtensionPolicy,
  setConfigValue as defaultSet,
  setProviderAccount as defaultSetProviderAccount,
  setProviderBaseURL as defaultSetProviderBaseURL,
  setProviderModel as defaultSetProviderModel,
  setSandboxConfig as defaultSetSandboxConfig,
} from "../config/mutate"
import type { CliConfigFile } from "../config/schema"
import { boolFlag, type ParsedArgs } from "./args"
import { realOutput, type OutputSink } from "./output"

export interface ConfigDeps {
  home?: string
  loadConfig?: (flags?: Partial<CliConfigFile>) => ReturnType<typeof defaultLoadConfig>
  setConfigValue?: typeof defaultSet
  setProviderBaseURL?: typeof defaultSetProviderBaseURL
  setProviderModel?: typeof defaultSetProviderModel
  setProviderAccount?: typeof defaultSetProviderAccount
  setAgentBackendModel?: typeof defaultSetAgentBackendModel
  setBackendExtensionPolicy?: typeof defaultSetBackendExtensionPolicy
  setSandboxConfig?: typeof defaultSetSandboxConfig
  out?: OutputSink
  env?: Record<string, string | undefined>
}

/** Matches the nested `set` path `providers.<id>.baseURL`. */
const PROVIDER_BASE_URL_KEY = /^providers\.([^.]+)\.baseURL$/

/** Matches the nested `set` path `providers.<id>.model` (per-provider model memory). */
const PROVIDER_MODEL_KEY = /^providers\.([^.]+)\.model$/

/** Matches the nested `set` path `providers.<id>.account` (per-provider named account). */
const PROVIDER_ACCOUNT_KEY = /^providers\.([^.]+)\.account$/

/**
 * Matches `agentBackends.<preset>.model` — the model one external agent
 * backend remembers (`agentBackends[presetId].model`). Routed to the backend
 * writer rather than the provider one: an external agent is not a chat
 * provider, and sharing the record would rewrite the built-in sidecar's model.
 */
const BACKEND_MODEL_KEY = /^agentBackends\.([^.]+)\.model$/

/**
 * Matches `agentBackends.<preset>.piExtensionPolicy` — how much of the user's
 * own Pi stack a Cognia Pi session loads (ADR-0119). The one external-backend
 * setting that is not a model, and the one a user has to be able to change:
 * an isolated session cannot see a provider that a Pi extension contributes.
 */
const BACKEND_EXTENSION_POLICY_KEY = /^agentBackends\.([^.]+)\.piExtensionPolicy$/

/**
 * Whether tools run inside the OS sandbox. A refusal on a platform without one
 * names this key, so it has to be settable without editing `config.json`.
 */
const SANDBOX_ENABLED_KEY = "sandbox.enabled"

/**
 * Resolve a `config get` key against the redacted resolved config. Top-level
 * keys resolve directly; dotted keys (`agentBackends.pi-rpc.model`,
 * `providers.deepseek.baseURL`, `statusBar.theme`) walk nested objects, so
 * every path `config set` writes is also readable. Own-property lookup only —
 * `constructor.prototype`-style segments must not reach the prototype chain.
 */
function lookupConfigValue(root: Record<string, unknown>, key: string): unknown {
  let value: unknown = root
  for (const segment of key.split(".")) {
    if (
      value === null ||
      typeof value !== "object" ||
      !Object.prototype.hasOwnProperty.call(value, segment)
    ) {
      return undefined
    }
    value = (value as Record<string, unknown>)[segment]
  }
  return value
}

const SENSITIVE_HEADER_KEY = /authorization|api[-_]?key|token|secret|cookie|password/i

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER_KEY.test(k) ? "***" : v])
  )
}

function redactCustomLimitsSource<
  T extends { token?: string; request?: { headers?: Record<string, string> } },
>(source: T): T {
  return {
    ...source,
    ...(source.token ? { token: "***" } : {}),
    ...(source.request?.headers
      ? {
          request: {
            ...source.request,
            headers: redactHeaders(source.request.headers),
          },
        }
      : {}),
  }
}

export async function configCommand(args: ParsedArgs, deps: ConfigDeps = {}): Promise<number> {
  const out = deps.out ?? realOutput
  const env = deps.env ?? process.env
  const home = deps.home ?? resolveHome(env, os.homedir())
  const loadConfig = deps.loadConfig ?? defaultLoadConfig
  const setConfigValue = deps.setConfigValue ?? defaultSet
  const setProviderBaseURL = deps.setProviderBaseURL ?? defaultSetProviderBaseURL
  const setProviderModel = deps.setProviderModel ?? defaultSetProviderModel
  const setProviderAccount = deps.setProviderAccount ?? defaultSetProviderAccount
  const setAgentBackendModel = deps.setAgentBackendModel ?? defaultSetAgentBackendModel
  const setBackendExtensionPolicy =
    deps.setBackendExtensionPolicy ?? defaultSetBackendExtensionPolicy
  const setSandboxConfig = deps.setSandboxConfig ?? defaultSetSandboxConfig

  const json = boolFlag(args, "json")
  const wrote = (key: string, file: string): number => {
    if (json) out.json({ set: key, file })
    else out.write(`Set ${key} in ${file}\n`)
    return 0
  }

  switch (args.subcommand) {
    case "path": {
      if (json) {
        out.json({ config: userConfigPath(home), credentials: credentialsPath(home) })
        return 0
      }
      out.write(`config:      ${userConfigPath(home)}\n`)
      out.write(`credentials: ${credentialsPath(home)}\n`)
      return 0
    }
    case "get": {
      let config: ReturnType<typeof defaultLoadConfig>
      try {
        config = loadConfig()
      } catch (err) {
        out.error(`config error: ${(err as Error).message}`)
        return 2
      }
      // Never print secrets — redact provider & search-provider API keys and subscription tokens.
      const redacted = {
        ...config,
        providers: Object.fromEntries(
          Object.entries(config.providers).map(([id, p]) => [
            id,
            {
              ...p,
              apiKey: p.apiKey ? "***" : undefined,
              authToken: p.authToken ? "***" : undefined,
              headers: p.headers
                ? Object.fromEntries(Object.keys(p.headers).map((name) => [name, "***"]))
                : undefined,
            },
          ])
        ),
        ...(config.search?.providers
          ? {
              search: {
                ...config.search,
                providers: Object.fromEntries(
                  Object.entries(config.search.providers).map(([id, p]) => [
                    id,
                    {
                      ...p,
                      apiKey: p.apiKey ? "***" : undefined,
                    },
                  ])
                ),
              },
            }
          : {}),
        ...(config.customLimitsSources
          ? {
              customLimitsSources: Array.isArray(config.customLimitsSources)
                ? config.customLimitsSources.map((source) => redactCustomLimitsSource(source))
                : Object.fromEntries(
                    Object.entries(
                      config.customLimitsSources as Record<
                        string,
                        { token?: string; request?: { headers?: Record<string, string> } }
                      >
                    ).map(([id, source]) => [id, redactCustomLimitsSource(source)])
                  ),
            }
          : {}),
      }
      const key = args.positionals[0]
      if (key) {
        const value = lookupConfigValue(redacted, key)
        if (value === undefined) {
          out.error(`config get: unknown key "${key}"`)
          return 2
        }
        if (json) out.json(value)
        else
          out.write(
            typeof value === "string" ? value + "\n" : JSON.stringify(value, null, 2) + "\n"
          )
      } else {
        out.json(redacted)
      }
      return 0
    }
    case "set": {
      const [key, ...rest] = args.positionals
      const value = rest.join(" ")
      if (!key || !value) {
        out.error("config set: usage — config set <key> <value>")
        return 2
      }
      const providerBaseURLMatch = key.match(PROVIDER_BASE_URL_KEY)
      const providerModelMatch = key.match(PROVIDER_MODEL_KEY)
      const providerAccountMatch = key.match(PROVIDER_ACCOUNT_KEY)
      const backendModelMatch = key.match(BACKEND_MODEL_KEY)
      const backendPolicyMatch = key.match(BACKEND_EXTENSION_POLICY_KEY)
      try {
        if (providerBaseURLMatch) {
          const path = setProviderBaseURL(home, providerBaseURLMatch[1], value)
          return wrote(key, path)
        }
        if (providerModelMatch) {
          const path = setProviderModel(home, providerModelMatch[1], value)
          return wrote(key, path)
        }
        if (providerAccountMatch) {
          const path = setProviderAccount(home, providerAccountMatch[1], value)
          return wrote(key, path)
        }
        if (backendModelMatch) {
          const path = setAgentBackendModel(home, backendModelMatch[1], value)
          return wrote(key, path)
        }
        if (backendPolicyMatch) {
          const path = setBackendExtensionPolicy(home, backendPolicyMatch[1], value)
          return wrote(key, path)
        }
        if (key === SANDBOX_ENABLED_KEY) {
          if (value !== "true" && value !== "false") {
            throw new Error(`${key} must be true or false`)
          }
          return wrote(key, setSandboxConfig(home, { enabled: value === "true" }))
        }
        const path = setConfigValue(home, key, value)
        return wrote(key, path)
      } catch (err) {
        out.error(`config set failed: ${(err as Error).message}`)
        return 2
      }
    }
    default:
      out.error("config: expected a subcommand — get | set | path")
      return 2
  }
}
