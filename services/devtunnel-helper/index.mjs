#!/usr/bin/env node
/**
 * Session-scoped Microsoft Dev Tunnels NDJSON stdio helper (ADR-0235 §2).
 *
 * Protocol (closed allowlist — no free-form methods or arbitrary shell escapes):
 *   discover  — list tunnels owned by the caller via Microsoft Dev Tunnels REST API
 *               or local `devtunnel`/`code` CLI. Token arrives ONLY in stdin JSON
 *               (never argv or process env) and is never echoed or logged.
 *   connect   — bind this helper session to one `{ tunnelId, clusterId, hostAccessToken? }`.
 *   forward   — publish a loopback port on the bound tunnel (`https://<id>-<port>.<cluster>.devtunnels.ms`).
 *   unforward — remove a previously forwarded port from the bound tunnel.
 *   stat, mkdirp, write, spawn — unavailable until an authenticated remote
 *               relay is verified (ADR-0235 S2). Port binding is insufficient.
 *   close     — tear down the helper session and exit cleanly.
 *
 * Security invariants (ADR-0235 §2 & §4):
 * - Automatic local listeners for forwarded ports are disabled.
 * - Only `https://*.devtunnels.ms` origins are emitted for Dev Tunnel routes.
 * - Tokens live strictly in process memory for the active session and are zeroed
 *   on `close`.
 */

import { existsSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { execFile } from "node:child_process"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const ALLOWED_METHODS = new Set([
  "discover",
  "connect",
  "forward",
  "unforward",
  "stat",
  "mkdirp",
  "write",
  "spawn",
  "close",
])

export const DEVTUNNEL_API_BASE = "https://global.rel.tunnels.api.visualstudio.com/api/v1"
export const DEVTUNNEL_HOST_SUFFIX = ".devtunnels.ms"
export const DEFAULT_INGRESS_PORT = 27896
const MAX_OUTPUT_BYTES = 256 * 1024

/**
 * Construct the canonical public HTTPS URL for a forwarded Microsoft Dev Tunnel port.
 * Rejects invalid tunnel ids, clusters, or out-of-range ports.
 */
export function buildDevTunnelPortUrl(tunnelId, clusterId, port) {
  const cleanId = String(tunnelId ?? "").trim()
  const cleanCluster = String(clusterId ?? "")
    .trim()
    .toLowerCase()
  const numPort = Number(port)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(cleanId)) {
    throw new Error("invalid tunnelId")
  }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(cleanCluster)) {
    throw new Error("invalid clusterId")
  }
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
    throw new Error("invalid port")
  }
  return `https://${cleanId}-${numPort}.${cleanCluster}${DEVTUNNEL_HOST_SUFFIX}`
}

/** Validate that a URL is a clean `https://*.devtunnels.ms` origin. */
export function isValidDevTunnelUrl(raw) {
  try {
    const parsed = new URL(String(raw ?? "").trim())
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase().endsWith(DEVTUNNEL_HOST_SUFFIX) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    )
  } catch {
    return false
  }
}

function authHeaderFor(provider, token) {
  const clean = String(token ?? "").trim()
  if (!clean) throw new Error("token is required")
  const scheme = provider === "entra" || provider === "microsoft" ? "Bearer" : "github"
  return `${scheme} ${clean}`
}

export function createSessionHandler(deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const execCli =
    deps.execCli ??
    (async (bin, args, timeoutMs = 15_000) => {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
      })
      return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }
    })

  /** @type {{ provider: string; token: string; tunnelId: string; clusterId: string; apiBase: string } | null} */
  let bound = null

  async function apiRequest(
    method,
    path,
    { provider, token, apiBase = DEVTUNNEL_API_BASE, body } = {}
  ) {
    if (typeof fetchImpl !== "function") {
      throw new Error("fetch API is unavailable in this Node runtime")
    }
    const headers = {
      Authorization: authHeaderFor(provider, token),
      Accept: "application/json",
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json"
    }
    const response = await fetchImpl(`${apiBase}${path}`, {
      redirect: "error",
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (!response.ok) {
      const text = (await response.text().catch(() => "")).slice(0, 512)
      throw new Error(`devtunnels API ${method} ${path} failed (${response.status}): ${text}`)
    }
    if (response.status === 204) return null
    return await response.json()
  }

  return {
    async handle(request) {
      if (!request || typeof request !== "object") {
        throw new Error("request must be a JSON object")
      }
      const method = String(request.method ?? "")
      if (!ALLOWED_METHODS.has(method)) {
        throw new Error(`unsupported devtunnel-helper method: ${method}`)
      }
      const params = request.params && typeof request.params === "object" ? request.params : {}

      if (params.apiBase !== undefined && params.apiBase !== DEVTUNNEL_API_BASE) {
        throw new Error("Unsupported Dev Tunnels apiBase")
      }
      switch (method) {
        case "discover": {
          const provider = String(params.provider ?? "github")
          const token = typeof params.token === "string" ? params.token : ""
          const apiBase = typeof params.apiBase === "string" ? params.apiBase : DEVTUNNEL_API_BASE
          if (token.trim()) {
            const payload = await apiRequest("GET", "/tunnels?includePorts=true", {
              provider,
              token,
              apiBase,
            })
            const rawTunnels = Array.isArray(payload?.tunnels)
              ? payload.tunnels
              : Array.isArray(payload)
                ? payload
                : []
            return {
              tunnels: rawTunnels.map((item) => ({
                tunnelId: String(item.tunnelId ?? ""),
                clusterId: String(item.clusterId ?? ""),
                name: typeof item.name === "string" ? item.name : null,
                status: item.status?.hostConnectionCount > 0 ? "online" : "offline",
                ports: Array.isArray(item.ports)
                  ? item.ports.map((p) => Number(p.portNumber)).filter((n) => Number.isInteger(n))
                  : [],
              })),
            }
          }
          // Fallback to local `devtunnel` CLI when no API token was supplied.
          try {
            const { stdout } = await execCli("devtunnel", ["list", "--json"])
            const parsed = JSON.parse(stdout || "{}")
            const list = Array.isArray(parsed?.tunnels) ? parsed.tunnels : []
            return {
              tunnels: list.map((item) => ({
                tunnelId: String(item.tunnelId ?? "").split(".")[0] ?? "",
                clusterId:
                  String(item.tunnelId ?? "").split(".")[1] ?? String(item.clusterId ?? ""),
                name: typeof item.name === "string" ? item.name : null,
                status: Number(item.hostConnections ?? 0) > 0 ? "online" : "offline",
                ports: [],
              })),
            }
          } catch (error) {
            throw Object.assign(
              new Error(
                `devtunnel discovery requires a GitHub/Entra token or installed devtunnel CLI: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
              ),
              { code: "CLI_UNAVAILABLE" }
            )
          }
        }

        case "connect": {
          const tunnelId = String(params.tunnelId ?? "").trim()
          const clusterId = String(params.clusterId ?? "")
            .trim()
            .toLowerCase()
          const provider = String(params.provider ?? "github")
          const token = String(params.token ?? "")
          const apiBase = typeof params.apiBase === "string" ? params.apiBase : DEVTUNNEL_API_BASE
          // Validate identifiers eagerly.
          buildDevTunnelPortUrl(tunnelId, clusterId, DEFAULT_INGRESS_PORT)
          bound = { provider, token, tunnelId, clusterId, apiBase }
          return {
            connected: true,
            tunnelId,
            clusterId,
          }
        }

        case "forward": {
          if (!bound) throw new Error("devtunnel session is not connected")
          const port = Number(params.port ?? DEFAULT_INGRESS_PORT)
          const publicUrl = buildDevTunnelPortUrl(bound.tunnelId, bound.clusterId, port)
          if (bound.token.trim()) {
            await apiRequest(
              "PUT",
              `/tunnels/${encodeURIComponent(bound.tunnelId)}/ports/${port}?api-version=2023-09-27-preview`,
              {
                provider: bound.provider,
                token: bound.token,
                apiBase: bound.apiBase,
                body: {
                  portNumber: port,
                  protocol: "https",
                  accessControl: {
                    entries: [
                      {
                        type: "Anonymous",
                        subjects: [],
                        scopes: ["connect"],
                      },
                    ],
                  },
                },
              }
            )
          } else {
            await execCli("devtunnel", [
              "port",
              "create",
              `${bound.tunnelId}.${bound.clusterId}`,
              "-p",
              String(port),
              "--protocol",
              "https",
            ])
          }
          if (!isValidDevTunnelUrl(publicUrl)) {
            throw new Error("constructed tunnel URL failed origin validation")
          }
          return { port, publicUrl }
        }

        case "unforward": {
          if (!bound) throw new Error("devtunnel session is not connected")
          const port = Number(params.port ?? DEFAULT_INGRESS_PORT)
          buildDevTunnelPortUrl(bound.tunnelId, bound.clusterId, port)
          if (bound.token.trim()) {
            await apiRequest(
              "DELETE",
              `/tunnels/${encodeURIComponent(bound.tunnelId)}/ports/${port}?api-version=2023-09-27-preview`,
              {
                provider: bound.provider,
                token: bound.token,
                apiBase: bound.apiBase,
              }
            )
          } else {
            await execCli("devtunnel", [
              "port",
              "delete",
              `${bound.tunnelId}.${bound.clusterId}`,
              "-p",
              String(port),
            ])
          }
          return { port, removed: true }
        }

        case "stat":
        case "mkdirp":
        case "write":
        case "spawn": {
          if (!bound) throw new Error("devtunnel session is not connected")
          throw new Error(
            `devtunnel remote shell primitive '${method}' requires an active VS Code tunnel CLI relay socket`
          )
        }

        case "close": {
          bound = null
          return { closed: true }
        }

        default:
          throw new Error(`unsupported devtunnel-helper method: ${method}`)
      }
    },
  }
}

export async function runStdioLoop(input = process.stdin, output = process.stdout, deps = {}) {
  const session = createSessionHandler(deps)
  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let id = null
    try {
      const msg = JSON.parse(trimmed)
      id = msg.id ?? null
      const result = await session.handle(msg)
      output.write(`${JSON.stringify({ id, ok: true, result })}\n`)
      if (msg.method === "close") {
        break
      }
    } catch (error) {
      const code =
        error && typeof error === "object" && typeof error.code === "string"
          ? error.code
          : error instanceof SyntaxError
            ? "INVALID_REQUEST"
            : "DEVTUNNEL_ERROR"
      output.write(
        `${JSON.stringify({
          id,
          ok: false,
          code,
          error: error instanceof Error ? error.message : String(error),
        })}\n`
      )
    }
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  await runStdioLoop()
}
