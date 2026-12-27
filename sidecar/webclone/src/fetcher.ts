import { extname } from "node:path"
import { request as httpRequest } from "node:http"
import { request as httpsRequest, type RequestOptions } from "node:https"
import type { Agent, IncomingMessage } from "node:http"
import { readNoProxy, shouldBypass } from "@cognia/network-guard/proxy-bypass"
import { createTunnelAgent, parseProxyUrl } from "@cognia/network-guard/proxy-tunnel"
import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"
import { isValidCachedResponse, mimeFromExt, checkResourceFilter } from "./validators.js"
import {
  type AssetType,
  type Asset,
  type AssetRef,
  type SnapshotOptions,
  MAX_INLINE_SIZE,
} from "./types.js"
import { runPool } from "./worker/pool.js"
import { guardOutboundUrl } from "./ssrf-guard.js"

const MAX_REDIRECTS = 10

type ProxyEnv = Record<string, string | undefined>

/** One agent per proxy and target scheme, so requests share its connections. */
const proxyAgents = new Map<string, Agent>()

/**
 * The agent `url` goes through, or undefined when it goes direct: no proxy
 * variable is set, or `NO_PROXY` names the host.
 *
 * Throws for a proxy no agent can use. Going direct instead would leave the
 * route the user asked for.
 */
export function resolveProxyAgent(url: string, env: ProxyEnv = process.env): Agent | undefined {
  const isHttps = new URL(url).protocol === "https:"
  const schemes = isHttps ? ["HTTPS_PROXY", "HTTP_PROXY"] : ["HTTP_PROXY", "HTTPS_PROXY"]
  const proxyUrl = [...schemes, "ALL_PROXY"]
    .flatMap((name) => [env[name], env[name.toLowerCase()]])
    .find((value) => value?.trim())
    ?.trim()
  if (!proxyUrl || shouldBypass(url, readNoProxy(env).entries)) return undefined

  const key = `${isHttps ? "https" : "http"} ${proxyUrl}`
  let agent = proxyAgents.get(key)
  if (!agent) {
    agent = createProxyAgent(proxyUrl, isHttps)
    proxyAgents.set(key, agent)
  }
  return agent
}

function createProxyAgent(proxyUrl: string, isHttps: boolean): Agent {
  const endpoint = parseProxyUrl(proxyUrl)
  if (endpoint.protocol === "socks5") return createTunnelAgent(endpoint, isHttps)
  // An https: page needs a CONNECT tunnel. An http: page is asked of the proxy
  // itself, because many proxies refuse to tunnel to port 80.
  const options = { keepAlive: true }
  return (isHttps
    ? new HttpsProxyAgent(proxyUrl, options)
    : new HttpProxyAgent(proxyUrl, options)) as unknown as Agent
}

export interface FetchResult {
  buffer: Buffer
  mime: string
  status: number
  ok: boolean
  isHtmlLike: boolean
}

/**
 * Validate that a URL uses http or https protocol.
 */
function validateUrlScheme(url: string): void {
  try {
    const u = new URL(url)
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(`Unsupported protocol: ${u.protocol}`)
    }
  } catch (err: unknown) {
    throw new Error(`Invalid URL: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    })
  }
}

/**
 * Normalize a single header value from http.IncomingHttpHeaders to string.
 */
function headerValue(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return val[0]
  return val ?? ""
}

/**
 * Fetch `url` within `timeout` ms, all of its redirects included. The pool's own
 * limit in `downloadAllAssets` counts one `timeout` per attempt.
 */
export async function fetchWithTimeout(
  url: string,
  timeout: number,
  referer?: string,
  maxSize?: number
): Promise<FetchResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    let target = url
    for (let redirects = 0; ; redirects += 1) {
      const answer = await requestOnce(target, controller.signal, referer, maxSize)
      if (typeof answer !== "string") return answer
      if (redirects >= MAX_REDIRECTS) throw new Error(`Too many redirects for ${url}`)
      target = answer
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Timeout after ${timeout}ms`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** One request: its result, or the address it redirects to. */
async function requestOnce(
  url: string,
  signal: AbortSignal,
  referer?: string,
  maxSize?: number
): Promise<FetchResult | string> {
  validateUrlScheme(url)
  // SSRF gate — enforced on the entry URL, every sub-resource, and every
  // redirect target. This is the single choke point all HTTP-adapter fetches
  // funnel through.
  guardOutboundUrl(url)

  const urlObj = new URL(url)
  const isHttps = urlObj.protocol === "https:"
  const options: RequestOptions = {
    hostname: urlObj.hostname,
    port: urlObj.port || (isHttps ? 443 : 80),
    path: urlObj.pathname + urlObj.search,
    method: "GET",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      ...(referer ? { Referer: referer } : {}),
    },
    signal,
    agent: resolveProxyAgent(url),
  }

  return new Promise<FetchResult | string>((resolve, reject) => {
    const req = (isHttps ? httpsRequest : httpRequest)(options, (res: IncomingMessage) => {
      const statusCode = res.statusCode ?? 0

      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        // Consume the response body so the connection can be used again.
        res.resume()
        try {
          resolve(new URL(res.headers.location, url).href)
        } catch (error) {
          reject(error)
        }
        return
      }

      const refuseSize = (size: number, limit: number) => {
        reject(new SizeLimitError(size, limit))
        req.destroy()
      }

      // Check Content-Length header before reading
      if (maxSize && maxSize > 0) {
        const size = parseInt(headerValue(res.headers["content-length"]), 10)
        if (!isNaN(size) && size > maxSize) {
          refuseSize(size, maxSize)
          return
        }
      }

      const chunks: Buffer[] = []
      let totalLength = 0

      res.on("data", (chunk: Buffer) => {
        totalLength += chunk.length
        if (maxSize && maxSize > 0 && totalLength > maxSize) {
          refuseSize(totalLength, maxSize)
          return
        }
        chunks.push(chunk)
      })

      res.on("end", () => {
        const buffer = Buffer.concat(chunks)
        const contentType = headerValue(res.headers["content-type"]) || mimeFromExt(url)

        resolve({
          buffer,
          mime: contentType,
          status: statusCode,
          ok: statusCode >= 200 && statusCode < 300,
          isHtmlLike: contentType.includes("text/html"),
        })
      })

      res.on("error", reject)
    })

    req.on("error", reject)
    req.end()
  })
}

/**
 * Calculate retry backoff delay with configurable initial/max values.
 * Uses exponential backoff: initialDelay * 2^attempt, capped at maxDelay.
 */
function retryDelay(attempt: number, initialDelay: number, maxDelay: number): number {
  return Math.min(initialDelay * Math.pow(2, attempt), maxDelay)
}

export class SizeLimitError extends Error {
  size: number
  limit: number
  constructor(size: number, limit: number) {
    super(`File too large: ${size} bytes (max ${limit})`)
    this.name = "SizeLimitError"
    this.size = size
    this.limit = limit
  }
}

function classifyAssetType(url: string, refType: AssetType): AssetType {
  if (refType !== "other") return refType
  const ext = extname(url.split("?")[0]).toLowerCase()
  if ([".css"].includes(ext)) return "css"
  if ([".js", ".mjs"].includes(ext)) return "js"
  if ([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".avif", ".ico"].includes(ext))
    return "img"
  if ([".woff", ".woff2", ".ttf", ".otf", ".eot"].includes(ext)) return "font"
  if ([".mp4", ".webm", ".mp3", ".wav", ".mov"].includes(ext)) return "media"
  return "other"
}

export async function downloadSingleAsset(
  ref: AssetRef,
  options: SnapshotOptions,
  referer: string
): Promise<Asset> {
  const asset: Asset = {
    originUrl: ref.url,
    type: classifyAssetType(ref.url, ref.type),
    status: "pending",
    size: 0,
    mime: "",
  }

  const filterResult = checkResourceFilter(ref.url, options)
  if (filterResult.skip) {
    asset.status = "skipped"
    asset.error = filterResult.reason
    return asset
  }

  const maxAttempts = Math.max(1, options.retryCount)
  const maxSize = options.maxFileSize ?? 0

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fetchWithTimeout(ref.url, options.timeout, referer, maxSize)

      if (!result.ok) {
        asset.error = `HTTP ${result.status}`
        if (attempt < maxAttempts) {
          const delay = retryDelay(
            attempt,
            options.retryInitialDelay ?? 200,
            options.retryMaxDelay ?? 2000
          )
          await new Promise((resolve) => setTimeout(resolve, delay))
          continue
        }
        asset.status = "failed"
        return asset
      }

      const ext = extname(new URL(ref.url).pathname) || ".bin"
      const filePath = `asset${ext}`

      if (!isValidCachedResponse(filePath, result.mime, result.buffer)) {
        asset.error = "Content validation failed"
        if (attempt < maxAttempts) {
          const delay = retryDelay(
            attempt,
            options.retryInitialDelay ?? 200,
            options.retryMaxDelay ?? 2000
          )
          await new Promise((resolve) => setTimeout(resolve, delay))
          continue
        }
        asset.status = "failed"
        return asset
      }

      asset.status = "fetched"
      asset.size = result.buffer.length
      asset.mime = result.mime

      if (asset.type === "css" || asset.type === "js") {
        asset.textContent = result.buffer.toString("utf8")
      }

      if (options.inline && asset.type !== "css" && asset.type !== "js") {
        if (result.buffer.length <= MAX_INLINE_SIZE) {
          asset.dataUri = `data:${result.mime};base64,${result.buffer.toString("base64")}`
        }
      }

      return asset
    } catch (err: unknown) {
      if (err instanceof SizeLimitError) {
        asset.status = "skipped"
        asset.error = err.message
        return asset
      }
      const message = err instanceof Error ? err.message : String(err)
      asset.error = message
      if (attempt < maxAttempts) {
        const delay = retryDelay(
          attempt,
          options.retryInitialDelay ?? 200,
          options.retryMaxDelay ?? 2000
        )
        await new Promise((resolve) => setTimeout(resolve, delay))
        continue
      }
      asset.status = "failed"
      return asset
    }
  }

  asset.status = "failed"
  return asset
}

export async function downloadAllAssets(
  refs: AssetRef[],
  options: SnapshotOptions,
  onProgress?: (asset: Asset, index: number, total: number) => void
): Promise<Asset[]> {
  const total = refs.length

  // Wrap each download operation as a separate task factory function
  const tasks = refs.map((ref) => () => downloadSingleAsset(ref, options, options.url))

  // Calculate pool timeout more accurately
  // Single resource can take: timeout * (retryCount + 1) + retry delays
  const perResourceTimeoutMs =
    options.timeout * (options.retryCount + 1) +
    options.retryCount * (options.retryMaxDelay ?? 2000)
  // Estimate total time based on resource count and concurrency
  const estimatedTotalMs = Math.min(
    120 * 1000, // Cap at 120s for safety
    perResourceTimeoutMs *
      Math.ceil(Math.max(1, Math.min(total, options.maxAssets)) / options.concurrency)
  )

  const results = await runPool(
    tasks,
    {
      concurrency: options.concurrency,
      maxTasks: options.maxAssets,
      timeoutMs: estimatedTotalMs,
    },
    (asset, _idx, completedCount) => {
      onProgress?.(asset, completedCount, total)
    }
  )

  return results.filter(Boolean)
}
