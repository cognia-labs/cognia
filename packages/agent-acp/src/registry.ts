import type { AgentFetch } from "@cognia/agent-contracts/host"

export const ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"
export const ACP_REGISTRY_CACHE_MS = 15 * 60_000

export interface AcpRegistryCommandDistribution {
  package: string
  args?: string[]
  env?: Record<string, string>
}

export interface AcpRegistryBinaryArtifact {
  archive: string
  sha256?: string
  cmd: string
  args?: string[]
  env?: Record<string, string>
}

export interface AcpRegistryAgent {
  id: string
  name: string
  version: string
  description: string
  repository?: string
  website?: string
  authors?: string[]
  license?: string
  /** License or terms-of-service URL (required by ACP Registry FORMAT.md except DimCode). */
  license_url?: string
  icon?: string
  distribution: {
    binary?: Record<string, AcpRegistryBinaryArtifact>
    npx?: AcpRegistryCommandDistribution
    uvx?: AcpRegistryCommandDistribution
  }
}

export interface AcpRegistryCatalog {
  version: string
  agents: AcpRegistryAgent[]
}

interface RegistryCache {
  catalog: AcpRegistryCatalog
  etag?: string
  expiresAt: number
}

let cache: RegistryCache | undefined

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function assertStringArray(value: unknown, field: string): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string" && !item.includes("\0"))
  ) {
    throw new Error(`ACP Registry ${field} must be a string array`)
  }
}

function validateCommandDistribution(value: unknown, field: string): void {
  if (!isRecord(value) || typeof value.package !== "string") {
    throw new Error(`ACP Registry ${field} distribution is invalid`)
  }
  if (value.args !== undefined) assertStringArray(value.args, `${field}.args`)
  if (
    value.env !== undefined &&
    (!isRecord(value.env) || !Object.values(value.env).every((item) => typeof item === "string"))
  ) {
    throw new Error(`ACP Registry ${field}.env is invalid`)
  }
}

function validateAgent(value: unknown): asserts value is AcpRegistryAgent {
  if (!isRecord(value)) throw new Error("ACP Registry agent must be an object")
  if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(value.id)) {
    throw new Error("ACP Registry agent id is invalid")
  }
  for (const field of ["name", "version", "description"] as const) {
    if (typeof value[field] !== "string" || !value[field]) {
      throw new Error(`ACP Registry agent ${field} is invalid`)
    }
  }
  if (!isRecord(value.distribution)) throw new Error("ACP Registry distribution is invalid")
  const distribution = value.distribution
  if (distribution.npx !== undefined) validateCommandDistribution(distribution.npx, "npx")
  if (distribution.uvx !== undefined) validateCommandDistribution(distribution.uvx, "uvx")
  if (distribution.binary !== undefined) {
    if (!isRecord(distribution.binary))
      throw new Error("ACP Registry binary distribution is invalid")
    for (const artifact of Object.values(distribution.binary)) {
      if (
        !isRecord(artifact) ||
        typeof artifact.archive !== "string" ||
        typeof artifact.cmd !== "string"
      ) {
        throw new Error("ACP Registry binary artifact is invalid")
      }
      if (artifact.args !== undefined) assertStringArray(artifact.args, "binary.args")
    }
  }
  if (!distribution.binary && !distribution.npx && !distribution.uvx) {
    throw new Error("ACP Registry agent has no distribution")
  }
}

export function validateAcpRegistry(value: unknown): AcpRegistryCatalog {
  if (
    !isRecord(value) ||
    typeof value.version !== "string" ||
    !/^\d+\.\d+\.\d+/.test(value.version)
  ) {
    throw new Error("ACP Registry version is invalid")
  }
  if (!Array.isArray(value.agents)) throw new Error("ACP Registry agents must be an array")
  for (const agent of value.agents) validateAgent(agent)
  return value as unknown as AcpRegistryCatalog
}

/**
 * Fetch the registry catalog through `fetcher`, the host's HTTP client (Cognia:
 * its proxy-aware fetch). Revalidates with the cached ETag and serves the
 * in-process cache for {@link ACP_REGISTRY_CACHE_MS}.
 */
export async function fetchAcpRegistry(options: {
  fetcher: AgentFetch
  fallback?: AcpRegistryCatalog
  now?: () => number
}): Promise<AcpRegistryCatalog> {
  const now = options.now?.() ?? Date.now()
  if (cache && now < cache.expiresAt) return cache.catalog
  const fetcher = options.fetcher
  const headers: Record<string, string> = { Accept: "application/json" }
  if (cache?.etag) headers["If-None-Match"] = cache.etag
  try {
    const response = await fetcher(ACP_REGISTRY_URL, {
      headers,
      cache: "no-store",
    })
    if (response.status === 304 && cache) {
      cache.expiresAt = now + ACP_REGISTRY_CACHE_MS
      return cache.catalog
    }
    if (!response.ok) throw new Error(`ACP Registry HTTP ${response.status}`)
    const catalog = validateAcpRegistry(await response.json())
    cache = {
      catalog,
      etag: response.headers.get("etag") ?? undefined,
      expiresAt: now + ACP_REGISTRY_CACHE_MS,
    }
    return catalog
  } catch (error) {
    if (cache) return cache.catalog
    if (options.fallback) return options.fallback
    throw error
  }
}

export function resetAcpRegistryCacheForTests(): void {
  cache = undefined
}
