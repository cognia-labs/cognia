/**
 * Health, authentication, handshake, and read-capability probes for personal
 * data sources (`F7`).
 *
 * Classifies each source into one actionable state:
 *  - `desktop_required` — standalone browser with no connected runtime host
 *  - `unconfigured`     — CLI/adapter missing or MCP preset not added yet
 *  - `disabled`         — adapter/MCP server exists locally but is switched off or untrusted
 *  - `reauth_required`  — user OAuth / keyring secret missing or rejected (401/403/scope)
 *  - `unreachable`      — binary spawn, MCP handshake, or read probe failed (e.g. ENOENT/timeout)
 *  - `missing_tools`    — MCP handshake succeeded but required read-only tools are absent
 *  - `ready`            — live handshake / auth + required read-only capabilities verified
 */

import {
  resolveLarkAuth,
  type LarkAuthBridgeResult,
} from "@/lib/auth-providers/feishu/cli/auth-bridge"
import {
  execLarkCli,
  locateLarkCliBinary,
  type ExecLarkCliInput,
  type LarkCliResult,
} from "@/lib/auth-providers/feishu/cli/exec-lark-cli"
import {
  runLarkCliProcess,
  type LarkCliProcessResult,
} from "@/lib/auth-providers/feishu/cli/process"
import type { KeyringStore } from "@/lib/credentials/keyring-store"
import {
  createMcpCredentialStore,
  hasMcpSecretRefs,
  resolveMcpSecrets,
} from "@/lib/mcp/credentials"
import {
  discoverMcpServerViaSidecar,
  type McpDiscoveryDependencies,
  type McpDiscoveryResult,
} from "@/lib/mcp/discovery"
import type { McpServer } from "@cognia/agent-config-types"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"
import { recordMcpCapabilities } from "@/lib/mcp/runtime-gateway"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
  getPersonalDataSourcePreset,
  normalizePersonalToolName,
  type PersonalDataSourceId,
} from "./presets"

export type PersonalDataSourceStatus =
  | "ready"
  | "unconfigured"
  | "disabled"
  | "reauth_required"
  | "unreachable"
  | "missing_tools"
  | "desktop_required"

export interface PersonalDataSourceHealth {
  sourceId: PersonalDataSourceId
  status: PersonalDataSourceStatus
  serverId?: string
  detectedVersion?: string
  accountLabel?: string
  verifiedTools?: readonly string[]
  missingTools?: readonly string[]
  detail?: string
  checkedAt: number
}

export interface ProbePersonalSourceOptions {
  hostAvailable?: boolean
  now?: number
  signal?: AbortSignal
  credentialStore?: KeyringStore
  runLarkCli?: (args: readonly string[]) => Promise<LarkCliProcessResult>
  resolveLarkAuth?: () => Promise<LarkAuthBridgeResult>
  execLarkCli?: (input: ExecLarkCliInput) => Promise<LarkCliResult>
  discoverMcpServer?: (
    server: McpServer,
    abortSignal?: AbortSignal,
    dependencies?: McpDiscoveryDependencies
  ) => Promise<McpDiscoveryResult>
  persistCapabilities?: (
    server: McpServer,
    tools: readonly { name: string; description?: string; inputSchema?: unknown }[]
  ) => Promise<void>
}

// Word-bounded auth failure detector so package names like
// `@gongrzhe/server-gmail-autoauth-mcp` (`autoauth`) or filesystem `EACCES:
// permission denied` never misclassify as `reauth_required` (B5).
const AUTH_FAILURE_RE =
  /\b(?:unauthorized|unauthenticated|auth(?:entication|orization)?\s*(?:failed|error|required|rejected|expired)|401|403|forbidden|invalid_grant|token\s*(?:expired|invalid|revoked|rejected)|expired\s*token|invalid\s*credential|missing\s*(?:scope|token|credential)|login\s*required|scope|permission\s*(?:denied|required|missing)\s*for\s*(?:scope|api|calendar|task|mail)|99991672|99991668)\b/i

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return err instanceof Error && err.name === "AbortError"
}

function scrubProbeDetail(detail: string | undefined): string | undefined {
  if (!detail) return detail
  const trimmed = detail.trim()
  if (!trimmed) return undefined
  const redacted = redactText(normalizeForRedaction(trimmed)).redacted
  return hasNoLeakingPii(redacted) ? redacted : "[redacted error detail]"
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const err = new Error(
    typeof signal.reason === "string" && signal.reason
      ? signal.reason
      : "Personal source probe aborted"
  )
  err.name = "AbortError"
  throw err
}

async function defaultRunLarkCli(args: readonly string[]): Promise<LarkCliProcessResult> {
  return runLarkCliProcess(locateLarkCliBinary(), args, {
    timeoutMs: 6_000,
    maxOutputBytes: 128 * 1024,
  })
}

function matchRequiredReadTools(
  advertisedTools: readonly { name: string }[],
  requiredCapabilities: readonly string[],
  alternatives?: Readonly<Record<string, readonly string[]>>
): { verifiedTools: string[]; missingTools: string[] } {
  const advertisedByNormalized = new Map<string, string>()
  for (const tool of advertisedTools) {
    if (typeof tool.name !== "string" || !tool.name.trim()) continue
    advertisedByNormalized.set(normalizePersonalToolName(tool.name), tool.name)
  }
  const verifiedTools: string[] = []
  const missingTools: string[] = []
  for (const required of requiredCapabilities) {
    const candidates = [required, ...(alternatives?.[required] ?? [])]
    let matched: string | undefined
    for (const candidate of candidates) {
      matched = advertisedByNormalized.get(normalizePersonalToolName(candidate))
      if (matched) break
    }
    if (matched) {
      verifiedTools.push(matched)
    } else {
      missingTools.push(required)
    }
  }
  return { verifiedTools, missingTools }
}

const LARK_READ_PROBES: ReadonlyArray<{
  capability: string
  args: readonly string[]
}> = [
  { capability: "lark.calendar.agenda_today", args: ["calendar", "+agenda"] },
  {
    capability: "lark.task.list_my_tasks",
    args: ["task", "+get-my-tasks", "--complete=false", "--page-limit", "1"],
  },
]

export async function probePersonalDataSource(
  sourceId: PersonalDataSourceId,
  options: ProbePersonalSourceOptions = {}
): Promise<PersonalDataSourceHealth> {
  const result = await probePersonalDataSourceRaw(sourceId, options)
  return result.detail ? { ...result, detail: scrubProbeDetail(result.detail) } : result
}

async function probePersonalDataSourceRaw(
  sourceId: PersonalDataSourceId,
  options: ProbePersonalSourceOptions = {}
): Promise<PersonalDataSourceHealth> {
  const checkedAt = options.now ?? Date.now()
  if (options.hostAvailable === false) {
    return {
      sourceId,
      status: "desktop_required",
      checkedAt,
    }
  }

  if (sourceId === "lark") {
    const runner = options.runLarkCli ?? defaultRunLarkCli
    const resolveAuth = options.resolveLarkAuth ?? (() => resolveLarkAuth({ identity: "user" }))
    const execLark = options.execLarkCli ?? execLarkCli
    try {
      throwIfAborted(options.signal)
      const versionRes = await runner(["--version"])
      throwIfAborted(options.signal)
      if (versionRes.notFound) {
        return {
          sourceId,
          status: "unconfigured",
          detail: versionRes.stderr || "lark-cli not installed",
          checkedAt,
        }
      }
      const combined = `${versionRes.stdout}\n${versionRes.stderr}`.trim()
      if (versionRes.exitCode !== 0 && AUTH_FAILURE_RE.test(combined)) {
        return {
          sourceId,
          status: "reauth_required",
          detail: combined,
          checkedAt,
        }
      }
      if (versionRes.exitCode !== 0 || versionRes.timedOut) {
        return {
          sourceId,
          status: "unreachable",
          detail: combined || "lark-cli check failed",
          checkedAt,
        }
      }
      const versionMatch = /(\d+\.\d+\.\d+)/.exec(combined)
      const detectedVersion = versionMatch ? versionMatch[1] : undefined

      // Step 2: verify Lark user OAuth bridge rather than stopping at `--version`.
      const auth = await resolveAuth()
      if (!auth.ok) {
        const status: PersonalDataSourceStatus =
          auth.reason === "adapter_disabled"
            ? "disabled"
            : auth.reason === "no_adapter" ||
                auth.reason === "invalid_adapter" ||
                auth.reason === "ambiguous_adapter"
              ? "unconfigured"
              : "reauth_required"
        return {
          sourceId,
          status,
          ...(detectedVersion ? { detectedVersion } : {}),
          ...("adapterId" in auth && auth.adapterId ? { accountLabel: auth.adapterId } : {}),
          detail: auth.message,
          checkedAt,
        }
      }

      // Step 3: run real read-only calendar and task probes under the user token.
      const verifiedTools: string[] = []
      const missingTools: string[] = []
      let firstAuthFailure: string | undefined
      let firstUnreachableFailure: string | undefined

      for (const probe of LARK_READ_PROBES) {
        const res = await execLark({
          args: probe.args,
          identity: "user",
          adapterId: auth.adapterId,
          timeoutMs: 6_000,
          __authOverride: auth,
        })
        if (res.status === "ok") {
          verifiedTools.push(probe.capability)
          continue
        }
        missingTools.push(probe.capability)
        const errorText = [res.message, res.stderr].filter(Boolean).join(" ").trim()
        if (res.reason === "binary_not_found") {
          return {
            sourceId,
            status: "unconfigured",
            ...(detectedVersion ? { detectedVersion } : {}),
            accountLabel: auth.adapterId,
            detail: errorText || "lark-cli binary not found",
            checkedAt,
          }
        }
        if (res.reason === "auth_unavailable" || AUTH_FAILURE_RE.test(errorText)) {
          firstAuthFailure ??= errorText || `${probe.capability} requires Lark authorization`
        } else {
          firstUnreachableFailure ??= errorText || `${probe.capability} read probe failed`
        }
      }

      if (firstAuthFailure) {
        return {
          sourceId,
          status: "reauth_required",
          ...(detectedVersion ? { detectedVersion } : {}),
          accountLabel: auth.adapterId,
          ...(verifiedTools.length > 0 ? { verifiedTools } : {}),
          missingTools,
          detail: firstAuthFailure,
          checkedAt,
        }
      }
      if (firstUnreachableFailure) {
        return {
          sourceId,
          status: "unreachable",
          ...(detectedVersion ? { detectedVersion } : {}),
          accountLabel: auth.adapterId,
          ...(verifiedTools.length > 0 ? { verifiedTools } : {}),
          missingTools,
          detail: firstUnreachableFailure,
          checkedAt,
        }
      }

      return {
        sourceId,
        status: "ready",
        ...(detectedVersion ? { detectedVersion } : {}),
        accountLabel: auth.adapterId,
        verifiedTools,
        checkedAt,
      }
    } catch (err) {
      if (isAbortLikeError(err, options.signal)) throw err
      const message = err instanceof Error ? err.message : String(err)
      return {
        sourceId,
        status: AUTH_FAILURE_RE.test(message) ? "reauth_required" : "unreachable",
        detail: message,
        checkedAt,
      }
    }
  }

  const preset = getPersonalDataSourcePreset(sourceId)
  const server = await findPersonalSourceMcpServer(sourceId)
  if (!server) {
    return {
      sourceId,
      status: "unconfigured",
      checkedAt,
    }
  }

  const trustState = server.trust?.state ?? "legacy"
  if (!server.enabled || (trustState !== "trusted" && trustState !== "legacy")) {
    return {
      sourceId,
      status: "disabled",
      serverId: server.id,
      checkedAt,
    }
  }

  const credentialStore = options.credentialStore ?? createMcpCredentialStore()
  if (hasMcpSecretRefs(server.config)) {
    try {
      await resolveMcpSecrets(server.config, credentialStore)
    } catch (err) {
      return {
        sourceId,
        status: "reauth_required",
        serverId: server.id,
        detail: err instanceof Error ? err.message : String(err),
        checkedAt,
      }
    }
  }

  // Real MCP handshake & tool discovery (`initialize` + `tools/list`). Never
  // report `ready` on a configured row alone (F7).
  const discover = options.discoverMcpServer ?? discoverMcpServerViaSidecar
  let discovery: McpDiscoveryResult
  try {
    discovery = await discover(server, options.signal, {
      resolveSecrets: (config) => resolveMcpSecrets(config, credentialStore),
    })
  } catch (err) {
    if (isAbortLikeError(err, options.signal)) throw err
    const message = err instanceof Error ? err.message : String(err)
    return {
      sourceId,
      status: AUTH_FAILURE_RE.test(message) ? "reauth_required" : "unreachable",
      serverId: server.id,
      detail: message,
      checkedAt,
    }
  }

  if (!discovery.ok) {
    const message = discovery.error?.trim() || "MCP handshake failed"
    return {
      sourceId,
      status: AUTH_FAILURE_RE.test(message) ? "reauth_required" : "unreachable",
      serverId: server.id,
      detail: message,
      checkedAt,
    }
  }

  const discoveredTools = discovery.tools ?? []
  const persistCaps =
    options.persistCapabilities ??
    (async (srv, tools) => {
      await recordMcpCapabilities(srv, {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema:
            tool.inputSchema &&
            typeof tool.inputSchema === "object" &&
            !Array.isArray(tool.inputSchema)
              ? (tool.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} },
        })),
        resources: discovery.resources ?? [],
        prompts: discovery.prompts ?? [],
      })
    })
  await persistCaps(server, discoveredTools).catch(() => undefined)

  const { verifiedTools, missingTools } = matchRequiredReadTools(
    discoveredTools,
    preset.requiredReadCapabilities,
    preset.requiredReadCapabilityAlternatives
  )
  if (missingTools.length > 0) {
    return {
      sourceId,
      status: "missing_tools",
      serverId: server.id,
      ...(verifiedTools.length > 0 ? { verifiedTools } : {}),
      missingTools,
      detail: `Missing required read-only tools: ${missingTools.join(", ")}`,
      checkedAt,
    }
  }

  return {
    sourceId,
    status: "ready",
    serverId: server.id,
    verifiedTools,
    checkedAt,
  }
}

export async function probeAllPersonalDataSources(
  options: ProbePersonalSourceOptions = {}
): Promise<Record<PersonalDataSourceId, PersonalDataSourceHealth>> {
  const results = await Promise.all(
    PERSONAL_DATA_SOURCE_PRESETS.map((preset) => probePersonalDataSource(preset.id, options))
  )
  return {
    lark: results[0],
    gmail: results[1],
    "google-calendar": results[2],
    outlook: results[3],
  }
}
