import { z } from "zod"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { normalizeShareBaseUrl } from "./default-endpoint"

const positive = z.number().int().positive()
const capabilities = z.object({
  drafts: z.literal(true),
  claims: z.literal(true),
  files: z.boolean(),
  organizations: z.boolean(),
  maxBodyBytes: positive,
  maxTtlSeconds: positive,
  maxBlobBytes: positive,
  maxShareBlobBytes: positive,
  maxBlobsPerShare: positive,
  blobChunkBytes: positive,
  availableBlobBytes: z.number().int().nonnegative().optional(),
})

export type ShareCapabilities = z.infer<typeof capabilities> & { serverTime?: number }

export class ShareDeploymentError extends Error {
  constructor(
    readonly reason:
      "invalid" | "unsupported" | "viewer" | "files" | "organization" | "storage" | "ttl",
    readonly maxTtlSeconds?: number
  ) {
    super(`Share service cannot be used: ${reason}`)
    this.name = "ShareDeploymentError"
  }
}

function canonicalBase(baseUrl: string): string {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ShareDeploymentError("invalid")
  }
  return normalizeShareBaseUrl(url.href)
}

export async function discoverShareService(
  baseUrl: string,
  request = proxyFetch,
  signal?: AbortSignal
): Promise<ShareCapabilities> {
  const response = await request(canonicalBase(baseUrl) + "/v1/share-capabilities", {
    method: "GET",
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    maxResponseBytes: 16 * 1024,
  })
  if (response.status === 404 || response.status === 405)
    throw new ShareDeploymentError("unsupported")
  if (!response.ok) throw new Error(`Share capabilities HTTP ${response.status}`)
  const parsed = capabilities.safeParse(await response.json().catch(() => null))
  if (!parsed.success) throw new ShareDeploymentError("invalid")
  const serverTime = Number(response.headers?.get("X-Share-Time"))
  return Number.isSafeInteger(serverTime) && serverTime > 0
    ? { ...parsed.data, serverTime }
    : parsed.data
}

export async function verifyShareDeployment(
  baseUrl: string,
  request = proxyFetch,
  signal?: AbortSignal,
  capabilitiesRequest = request
): Promise<ShareCapabilities> {
  const base = canonicalBase(baseUrl)
  const service = await discoverShareService(base, capabilitiesRequest, signal)
  const page = await request(base + "/share/view", {
    method: "GET",
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    maxResponseBytes: 2 * 1024 * 1024,
  })
  const marker =
    page.ok && page.headers.get("content-type")?.startsWith("text/html")
      ? (await page.text()).match(/<meta\s+name="cognia-share-api"\s+content="([^"]+)"/i)?.[1]
      : undefined
  if (!marker || canonicalBase(marker) !== base) throw new ShareDeploymentError("viewer")
  return service
}
