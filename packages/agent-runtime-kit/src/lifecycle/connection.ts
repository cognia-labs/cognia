/**
 * The connection part of a configuration: where its agent runs, and which
 * fields say how to reach it there.
 *
 * `process` and `network` are two answers to one question, and several adapters
 * read whichever they find first (OpenCode, Crush and Rovo Dev take a saved
 * endpoint over the command they would launch). A configuration that keeps both
 * after its owner moved it therefore runs on the side it was moved away from.
 * Every path that creates, edits or launches a configuration goes through here,
 * so only one side is ever stored.
 */

import type {
  ExternalAgentConfig,
  UpdateExternalAgentInput,
} from "@cognia/agent-contracts/external-agent"
import {
  EXTERNAL_AGENT_CREDENTIAL_SLOTS,
  type ExternalAgentCredentialSlot,
} from "@cognia/agent-contracts/external-agent-lifecycle"

/** `local`: Cognia launches it here. `remote`: it already runs at an address. */
export type ConnectionSide = "local" | "remote"

type ConnectionFields = Pick<
  ExternalAgentConfig,
  "protocol" | "transport" | "process" | "network" | "metadata"
>

/** Protocols that launch a local HTTP service unless the config has an endpoint. */
const LOCAL_SERVICE_PROTOCOLS: ReadonlySet<string> = new Set(["crush-http", "rovo-http"])

/** OpenCode keeps the address of the server it starts, and its login, on `metadata`. */
const OPENCODE_CONNECTION_METADATA = ["port", "hostname", "serverUsername"] as const

function endpointOf(config: { network?: { endpoint?: string } }): string {
  return config.network?.endpoint?.trim() ?? ""
}

function commandOf(config: { process?: { command?: string } }): string {
  return config.process?.command?.trim() ?? ""
}

function isOpenCode(protocol: string): boolean {
  return protocol === "opencode" || protocol === "opencode-v2"
}

/**
 * Where this configuration runs, or `null` when only its plugin's adapter knows
 * (a plugin protocol may legitimately use both halves).
 */
export function connectionSideOf(config: ConnectionFields): ConnectionSide | null {
  const { protocol } = config
  if (protocol.includes(":")) return null
  if (protocol === "opencode") {
    // Without a command, an endpoint is what the person typed: a preset can
    // leave its own `autoSpawnServer: true` beside the server they named.
    if (config.metadata?.autoSpawnServer === false) return "remote"
    if (commandOf(config) && config.metadata?.autoSpawnServer === true) return "local"
    if (endpointOf(config)) return "remote"
    return commandOf(config) || config.metadata?.autoSpawnServer === true ? "local" : "remote"
  }
  if (protocol === "opencode-v2" || LOCAL_SERVICE_PROTOCOLS.has(protocol)) {
    return endpointOf(config) ? "remote" : "local"
  }
  return config.transport === "stdio" ? "local" : "remote"
}

/**
 * The side of a configuration an edit was just laid over.
 *
 * For the protocols whose side is not their transport, what the edit itself
 * says comes first: a command sent to a configuration that still holds an
 * endpoint would otherwise read as "still remote".
 */
export function connectionSideAfter(
  merged: ConnectionFields,
  updates: UpdateExternalAgentInput
): ConnectionSide | null {
  const command = commandOf(updates)
  const endpoint = endpointOf(updates)
  if (merged.protocol === "opencode") {
    const autoSpawn = updates.metadata?.autoSpawnServer
    if (typeof autoSpawn === "boolean") {
      return autoSpawn && (command || !endpoint) ? "local" : "remote"
    }
  } else if (LOCAL_SERVICE_PROTOCOLS.has(merged.protocol)) {
    if (command && !endpoint) return "local"
    if (endpoint && !command) return "remote"
  }
  return connectionSideOf(merged)
}

function without<T extends object>(value: T, keys: readonly (keyof T | string)[]): T {
  const next = { ...value } as Record<string, unknown>
  for (const key of keys) delete next[key as string]
  return next as T
}

type ProcessConfig = NonNullable<ExternalAgentConfig["process"]>

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true
  return typeof value === "object" && Object.keys(value).length === 0
}

/**
 * A remote agent's `process` without anything to launch. What is left still
 * applies to it: the directory its sessions start in, and the environment,
 * which carries the launch profile of an isolated run.
 */
function withoutLaunch(process: ProcessConfig): ProcessConfig | undefined {
  const { command, args, ...rest } = process
  if (Object.values(rest).every(isEmpty)) return undefined
  return command || args?.length ? { ...rest, command: "", args: [] } : process
}

/**
 * Keep only the fields of the side a configuration is on.
 *
 * Identity-preserving when there is nothing to drop. OpenCode V2 is left alone:
 * its workspace and its key are read on both sides, and an empty endpoint is
 * how it says "find the local service".
 */
export function exclusiveConnection<T extends ConnectionFields>(
  config: T,
  side: ConnectionSide | null = connectionSideOf(config)
): T {
  if (side === null || config.protocol === "opencode-v2") return config
  if (side === "local") return config.network ? without(config, ["network"]) : config

  let next = config
  if (config.process) {
    const process = withoutLaunch(config.process)
    if (!process) next = without(next, ["process"])
    else if (process !== config.process) next = { ...next, process }
  }
  if (
    config.protocol === "opencode" &&
    config.metadata &&
    // With no endpoint the port and hostname ARE the address.
    endpointOf(config) &&
    ("port" in config.metadata || "hostname" in config.metadata)
  ) {
    next = { ...next, metadata: without(config.metadata, ["port", "hostname"]) }
  }
  return next
}

/** `null` removes a saved key; a partial edit has no other way to say it. */
function mergeMetadata(
  saved: ExternalAgentConfig["metadata"],
  updates: Record<string, unknown> | undefined
): ExternalAgentConfig["metadata"] {
  if (!updates) return saved
  const merged: Record<string, unknown> = { ...saved, ...updates }
  for (const key of Object.keys(updates)) if (updates[key] === null) delete merged[key]
  return merged
}

/**
 * Lay an edit over the connection part of a saved configuration.
 *
 * On the same side the halves merge field by field, so a partial edit keeps
 * what it does not mention. An edit that moves the configuration to the other
 * side replaces the whole part: nothing of the old address, launch or login
 * survives unless the edit itself carries it.
 */
export function mergeConnection(
  saved: ConnectionFields,
  updates: UpdateExternalAgentInput
): ConnectionFields {
  const protocol = updates.protocol ?? saved.protocol
  const merged: ConnectionFields = {
    protocol,
    transport: updates.transport ?? saved.transport,
    process: updates.process
      ? ({ ...saved.process, ...updates.process } as ExternalAgentConfig["process"])
      : saved.process,
    network: updates.network
      ? ({ ...saved.network, ...updates.network } as ExternalAgentConfig["network"])
      : saved.network,
    metadata: mergeMetadata(saved.metadata, updates.metadata),
  }
  const before = connectionSideOf(saved)
  const after = connectionSideAfter(merged, updates)
  if (before !== null && after !== null && before !== after) {
    merged.process = updates.process as ExternalAgentConfig["process"]
    merged.network = updates.network as ExternalAgentConfig["network"]
    if (isOpenCode(protocol) || isOpenCode(saved.protocol)) {
      const left = OPENCODE_CONNECTION_METADATA.filter((key) => updates.metadata?.[key] == null)
      if (merged.metadata) merged.metadata = without(merged.metadata, left)
    }
  }
  return exclusiveConnection(merged, after)
}

/**
 * The saved secrets that stop applying when a configuration changes side.
 *
 * A key or password belongs to the server it was typed for. Kept across the
 * move, it would be sent to a different one: OpenCode V2 puts a saved password
 * ahead of the one its local service announces, and fails to sign in.
 */
export function abandonedCredentialSlots(
  before: ConnectionFields,
  after: ConnectionFields
): ExternalAgentCredentialSlot[] {
  const from = connectionSideOf(before)
  const to = connectionSideOf(after)
  if (from === null || to === null || from === to) return []
  return EXTERNAL_AGENT_CREDENTIAL_SLOTS.filter((slot) => to === "remote" || slot !== "processEnv")
}
