/**
 * The desktop bridge for the read-only host inventory.
 *
 * `agent_extension_inventory` is a local-only command (target `client` in
 * `protocol/companion-commands.json`): it reads THIS machine's coding-agent
 * registries, so it always goes to the desktop's own IPC and never through a
 * selected remote Host. Off the desktop there is nothing to read, and the
 * answer says so as a typed result instead of an empty inventory, which would
 * claim that none of the five hosts is installed.
 */

import { isTauri } from "@/lib/tauri"

import {
  READ_ONLY_AGENT_HOSTS,
  type AgentExtensionInventory,
  type AgentExtensionPackage,
  type HostExtensionInventory,
  type HostInventoryStatus,
  type ReadOnlyAgentHost,
} from "./types"

export const AGENT_EXTENSION_INVENTORY_COMMAND = "agent_extension_inventory" as const

export type AgentExtensionInventoryResult =
  | { ok: true; inventory: AgentExtensionInventory }
  /** Not running in the desktop app: no local registries to read. */
  | { ok: false; reason: "desktop-required" }
  /** The command itself failed (not one host: the whole call). */
  | { ok: false; reason: "failed"; error: string }

export interface InventoryBridgeDeps {
  isDesktop: () => boolean
  /** The raw payload; `parseAgentExtensionInventory` validates it. */
  call: (command: string, args: Record<string, unknown>) => Promise<unknown>
}

function defaultDeps(): InventoryBridgeDeps {
  return {
    isDesktop: isTauri,
    call: async (command: string, args: Record<string, unknown>) => {
      const { localTransport } = await import("@/lib/tauri/transport-instance")
      return localTransport.call<unknown>(command, args)
    },
  }
}

const STATUSES: readonly HostInventoryStatus[] = ["ok", "not-installed", "unparseable"]

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function readPackage(raw: unknown): AgentExtensionPackage | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return null
  const source = isRecord(raw.source) ? raw.source : {}
  const contributes = isRecord(raw.contributes) ? raw.contributes : {}
  return {
    id: raw.id,
    name: raw.name,
    version: textOrNull(raw.version),
    description: textOrNull(raw.description),
    scope: raw.scope === "project" ? "project" : "user",
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : null,
    source: {
      kind: typeof source.kind === "string" ? source.kind : "unknown",
      spec: typeof source.spec === "string" ? source.spec : "",
      marketplace:
        isRecord(source.marketplace) &&
        typeof source.marketplace.kind === "string" &&
        typeof source.marketplace.spec === "string"
          ? { kind: source.marketplace.kind, spec: source.marketplace.spec }
          : null,
    },
    path: textOrNull(raw.path),
    contributes: {
      commands: strings(contributes.commands),
      hooks: strings(contributes.hooks),
      mcpServers: strings(contributes.mcpServers),
      skills: strings(contributes.skills),
      agents: strings(contributes.agents),
      tools: strings(contributes.tools),
    },
    contextChars:
      typeof raw.contextChars === "number" && Number.isFinite(raw.contextChars)
        ? Math.max(0, raw.contextChars)
        : 0,
    contextText: typeof raw.contextText === "string" ? raw.contextText : "",
  }
}

function readHost(raw: unknown): HostExtensionInventory | null {
  if (!isRecord(raw)) return null
  const host = raw.host
  if (typeof host !== "string" || !READ_ONLY_AGENT_HOSTS.includes(host as ReadOnlyAgentHost)) {
    return null
  }
  const status = STATUSES.includes(raw.status as HostInventoryStatus)
    ? (raw.status as HostInventoryStatus)
    : "unparseable"
  return {
    host: host as ReadOnlyAgentHost,
    status,
    error: textOrNull(raw.error),
    manifestKind: typeof raw.manifestKind === "string" ? raw.manifestKind : "",
    configPaths: strings(raw.configPaths),
    packages: Array.isArray(raw.packages)
      ? raw.packages.flatMap((pkg) => {
          const parsed = readPackage(pkg)
          return parsed ? [parsed] : []
        })
      : [],
    warnings: strings(raw.warnings),
  }
}

/**
 * Validate the wire payload. A host the payload omits is reported as
 * `unparseable` with an explanation rather than silently dropped, so the
 * center always shows all five read-only hosts.
 */
export function parseAgentExtensionInventory(raw: unknown): AgentExtensionInventory {
  const hosts = new Map<ReadOnlyAgentHost, HostExtensionInventory>()
  if (isRecord(raw) && Array.isArray(raw.hosts)) {
    for (const entry of raw.hosts) {
      const host = readHost(entry)
      if (host && !hosts.has(host.host)) hosts.set(host.host, host)
    }
  }
  return {
    hosts: READ_ONLY_AGENT_HOSTS.map(
      (host) =>
        hosts.get(host) ?? {
          host,
          status: "unparseable",
          error: "The desktop inventory did not report this host.",
          manifestKind: "",
          configPaths: [],
          packages: [],
          warnings: [],
        }
    ),
  }
}

/**
 * Read the five read-only hosts' installed packages. `projectRoot` adds the
 * project-scoped entries (project settings files, project extension dirs).
 */
export async function readAgentExtensionInventory(
  projectRoot?: string | null,
  deps?: Partial<InventoryBridgeDeps>
): Promise<AgentExtensionInventoryResult> {
  const resolved = { ...defaultDeps(), ...deps }
  if (!resolved.isDesktop()) return { ok: false, reason: "desktop-required" }
  try {
    const raw = await resolved.call(AGENT_EXTENSION_INVENTORY_COMMAND, {
      projectRoot: projectRoot?.trim() ? projectRoot.trim() : null,
    })
    return { ok: true, inventory: parseAgentExtensionInventory(raw) }
  } catch (error) {
    return {
      ok: false,
      reason: "failed",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
