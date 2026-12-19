/**
 * Shared Node TCP newline-delimited JSON (NDJSON) proxy client used by the
 * sidecar's External Bridge proxies (`orchestration-proxy-client` and
 * `computer-use-proxy`).
 *
 * Centralizes:
 * - Host/port parsing including bare and bracketed IPv6 (`[::1]:port`),
 * - Single-flight TCP connection deduplication (prevents parallel cold bursts
 *   from opening N duplicate sockets),
 * - Bounded connect and per-request timeouts,
 * - Strict byte-level `0x0A` LF framing with a hard line-size ceiling,
 * - Separation of application-level errors (`!resp.ok`) from socket/transport
 *   failures so one failed RPC never closes the healthy socket or kills
 *   unrelated concurrent multiplexed calls,
 * - Automatic cache invalidation when the remote peer closes or errors.
 */

export interface TcpProxyEnvelope {
  id: string
  token: string
  command: string
  args: Record<string, unknown>
}

export interface TcpProxyResponse {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface SharedTcpProxyOptions {
  /** Human/diagnostic label for error messages, e.g. `"orchestration_proxy"`. */
  label: string
  /** Env var name reported in invalid-address errors, e.g. `"COGNIA_ORCH_PROXY"`. */
  envVarName: string
  connectTimeoutMs?: number
  requestTimeoutMs?: number
  maxLineBytes?: number
}

export interface SharedTcpProxyClient {
  /** Send one RPC envelope over the cached multiplexed TCP connection. */
  send(addr: string, envelope: TcpProxyEnvelope, signal?: AbortSignal): Promise<TcpProxyResponse>
  /** Close and drop the cached connection (used in tests and teardown). */
  reset(): void
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024
const LF = 0x0a
const CR = 0x0d

/**
 * Parse `host:port`, `::1:port`, or bracketed `[::1]:port` addresses.
 * Rejects missing host, non-integer ports, and out-of-range ports.
 */
export function parseTcpProxyAddress(
  addr: string,
  envVarName: string
): { host: string; port: number } {
  const trimmed = addr.trim()
  let host: string
  let portStr: string
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]")
    if (closeBracket < 2 || trimmed[closeBracket + 1] !== ":") {
      throw new Error(`invalid ${envVarName} value: ${addr}`)
    }
    host = trimmed.slice(1, closeBracket)
    portStr = trimmed.slice(closeBracket + 2)
  } else {
    const sep = trimmed.lastIndexOf(":")
    if (sep < 1) {
      throw new Error(`invalid ${envVarName} value: ${addr}`)
    }
    host = trimmed.slice(0, sep)
    portStr = trimmed.slice(sep + 1)
  }
  const port = Number(portStr)
  if (!host || !portStr || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`invalid ${envVarName} value: ${addr}`)
  }
  return { host, port }
}

/** Generate a random request correlation id in Node/browser runtimes. */
export function tcpProxyRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

interface ActiveConnection {
  addr: string
  send(envelope: TcpProxyEnvelope, signal?: AbortSignal): Promise<TcpProxyResponse>
  close(): void
  isAlive(): boolean
}

/**
 * Create a lazily connected, single-flight multiplexed TCP NDJSON proxy client.
 *
 * Transport errors (`close`, `error`, connect failure) invalidate the cached
 * connection and reject only requests bound to that dead socket. Application
 * errors (`{ ok: false, error }`) are returned to the caller without tearing
 * down the shared connection.
 */
export function createSharedTcpProxyClient(options: SharedTcpProxyOptions): SharedTcpProxyClient {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES

  let active: ActiveConnection | null = null
  let connecting: { addr: string; promise: Promise<ActiveConnection> } | null = null

  async function openConnection(addr: string): Promise<ActiveConnection> {
    // static-export-exempt: Node socket transport, called only in sidecar/Node with Host proxy env.
    const net = (await import("node:net")) as typeof import("node:net")
    const { host, port } = parseTcpProxyAddress(addr, options.envVarName)

    const socket = net.createConnection({ host, port })
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error(`${options.label} connect timed out after ${connectTimeoutMs}ms`))
      }, connectTimeoutMs)
      const onConnect = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off("error", onError)
        resolve()
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off("connect", onConnect)
        reject(err)
      }
      socket.once("connect", onConnect)
      socket.once("error", onError)
    })
    socket.setNoDelay(true)
    socket.unref?.()

    interface PendingEntry {
      resolve: (resp: TcpProxyResponse) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }

    const pending = new Map<string, PendingEntry>()
    let alive = true
    let chunks: Uint8Array[] = []
    let pendingBytes = 0
    const decoder = new TextDecoder("utf-8")

    const invalidateAndFail = (message: string) => {
      if (!alive) return
      alive = false
      if (active === conn) active = null
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(message))
      }
      pending.clear()
      chunks = []
      pendingBytes = 0
    }

    const dispatchLine = (buf: Uint8Array) => {
      const end = buf.length > 0 && buf[buf.length - 1] === CR ? buf.length - 1 : buf.length
      if (end === 0) return
      const line = decoder.decode(buf.subarray(0, end))
      try {
        const resp = JSON.parse(line) as TcpProxyResponse
        const entry = pending.get(resp.id)
        if (entry) {
          pending.delete(resp.id)
          clearTimeout(entry.timer)
          entry.resolve(resp)
        }
      } catch {
        // Discard malformed frames — cannot authorize or complete a pending call.
      }
    }

    socket.on("data", (chunk: Buffer) => {
      let offset = 0
      for (;;) {
        const nl = chunk.indexOf(LF, offset)
        if (nl === -1) break
        const tail = chunk.subarray(offset, nl)
        const total = pendingBytes + tail.length
        if (total > maxLineBytes) {
          invalidateAndFail(`${options.label} response exceeded ${maxLineBytes}-byte frame limit`)
          socket.destroy()
          return
        }
        if (pendingBytes === 0) {
          dispatchLine(tail)
        } else {
          const merged = new Uint8Array(total)
          let at = 0
          for (const prev of chunks) {
            merged.set(prev, at)
            at += prev.length
          }
          merged.set(tail, at)
          chunks = []
          pendingBytes = 0
          dispatchLine(merged)
        }
        offset = nl + 1
      }
      if (offset < chunk.length) {
        const rest = chunk.subarray(offset)
        pendingBytes += rest.length
        if (pendingBytes > maxLineBytes) {
          invalidateAndFail(`${options.label} buffer exceeded ${maxLineBytes}-byte limit`)
          socket.destroy()
          return
        }
        chunks.push(Uint8Array.from(rest))
      }
    })

    socket.on("close", () => invalidateAndFail(`${options.label} socket closed`))
    socket.on("error", (err) => invalidateAndFail(`${options.label} socket error: ${err.message}`))

    const conn: ActiveConnection = {
      addr,
      isAlive: () => alive && !socket.destroyed,
      send(envelope, signal) {
        if (signal?.aborted) {
          return Promise.reject(new Error(`${options.label} request cancelled`))
        }
        if (!alive || socket.destroyed) {
          return Promise.reject(new Error(`${options.label} socket closed`))
        }
        return new Promise<TcpProxyResponse>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
          }
          const onAbort = () => {
            if (!pending.delete(envelope.id)) return
            cleanup()
            reject(new Error(`${options.label} request cancelled`))
          }
          const timer = setTimeout(() => {
            if (!pending.delete(envelope.id)) return
            cleanup()
            reject(new Error(`${options.label} request timed out after ${requestTimeoutMs}ms`))
          }, requestTimeoutMs)
          pending.set(envelope.id, {
            resolve: (resp) => {
              cleanup()
              resolve(resp)
            },
            reject: (err) => {
              cleanup()
              reject(err)
            },
            timer,
          })
          signal?.addEventListener("abort", onAbort, { once: true })
          try {
            socket.write(`${JSON.stringify(envelope)}\n`)
          } catch (err) {
            pending.delete(envelope.id)
            cleanup()
            reject(err instanceof Error ? err : new Error(String(err)))
          }
        })
      },
      close() {
        invalidateAndFail(`${options.label} socket closed`)
        try {
          socket.destroy()
        } catch {
          // already closed
        }
      },
    }

    return conn
  }

  async function ensureConnection(addr: string): Promise<ActiveConnection> {
    if (active && active.addr === addr && active.isAlive()) {
      return active
    }
    if (active && (active.addr !== addr || !active.isAlive())) {
      active.close()
      active = null
    }
    if (connecting && connecting.addr === addr) {
      return connecting.promise
    }
    const promise = openConnection(addr)
      .then((conn) => {
        active = conn
        return conn
      })
      .finally(() => {
        if (connecting?.promise === promise) connecting = null
      })
    connecting = { addr, promise }
    return promise
  }

  return {
    async send(addr, envelope, signal) {
      if (signal?.aborted) throw new Error(`${options.label} request cancelled`)
      const conn = signal
        ? await new Promise<ActiveConnection>((resolve, reject) => {
            const onAbort = () => reject(new Error(`${options.label} request cancelled`))
            signal.addEventListener("abort", onAbort, { once: true })
            ensureConnection(addr).then(
              (c) => {
                signal.removeEventListener("abort", onAbort)
                resolve(c)
              },
              (err) => {
                signal.removeEventListener("abort", onAbort)
                reject(err)
              }
            )
          })
        : await ensureConnection(addr)
      return conn.send(envelope, signal)
    },
    reset() {
      connecting = null
      if (active) {
        const old = active
        active = null
        old.close()
      }
    },
  }
}
