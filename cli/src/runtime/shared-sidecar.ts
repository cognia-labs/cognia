/**
 * The one sidecar a CLI process runs, shared by every session in it.
 *
 * The shared execution layer reaches the sidecar through a single process-wide
 * transport (`setTransport`): sends, interrupts, controls and every event
 * subscription. A sidecar per session made each new session replace that
 * transport, so the first session's sends, controls and listeners went to the
 * second session's process. The sidecar is multi-session (the desktop runs one
 * for all its chats), so the CLI does the same:
 *
 * - {@link cliSidecarTransport} is installed once and stays installed. It
 *   forwards to whichever sidecar is running, so a listener registered before
 *   the first sidecar starts, or across a restart after a crash, keeps hearing
 *   it.
 * - {@link acquireCliSidecar} hands each session a lease on the running
 *   sidecar, starting one when there is none (or the last one died). The last
 *   lease released shuts it down.
 * - Worker-tool admission is answered per session: the sidecar names the
 *   session in each `worker.admitTool` call.
 */
import { setTransport } from "@/lib/tauri"
import type { Transport } from "@/lib/tauri/transport-types"
import { unlessAborted } from "@/lib/utils/abort"

import {
  bootstrapSidecar,
  cliHostRpcHandlers,
  type BootstrapOptions,
  type SidecarBootstrap,
} from "./bootstrap"
import { COMMAND, SIDECAR_EVENT } from "./protocol"
import type { StdioTransport, WorkerToolAdmitter } from "./stdio-transport"

type Handler = (payload: unknown) => void

/** A transport that stays put while the sidecar behind it is started, lost and restarted. */
export class SidecarTransportProxy implements Transport {
  private live: StdioTransport | null = null
  private readonly handlers = new Map<string, Set<Handler>>()
  private readonly upstream = new Map<string, () => void>()

  /** Forward to `next` from now on (`null`: no sidecar). */
  attach(next: StdioTransport | null): void {
    for (const off of this.upstream.values()) off()
    this.upstream.clear()
    this.live = next
    for (const event of this.handlers.keys()) this.listen(event)
  }

  call<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T> {
    if (this.live) return this.live.call<T>(name, args)
    if (name === COMMAND.SIDECAR_STATUS) return Promise.resolve({ ready: false } as T)
    return Promise.reject(new Error("sidecar not running"))
  }

  subscribe<T = unknown>(event: string, handler: (payload: T) => void): () => void {
    let set = this.handlers.get(event)
    if (!set) {
      set = new Set()
      this.handlers.set(event, set)
      this.listen(event)
    }
    const own = handler as Handler
    set.add(own)
    let active = true
    return () => {
      if (!active) return
      active = false
      set.delete(own)
      if (set.size > 0 || this.handlers.get(event) !== set) return
      this.handlers.delete(event)
      this.upstream.get(event)?.()
      this.upstream.delete(event)
    }
  }

  private listen(event: string): void {
    if (!this.live || this.upstream.has(event)) return
    this.upstream.set(
      event,
      this.live.subscribe(event, (payload) => {
        for (const handler of [...(this.handlers.get(event) ?? [])]) {
          try {
            handler(payload)
          } catch {
            // One listener failing must not starve the others.
          }
        }
      })
    )
  }
}

/** The CLI's process-wide sidecar transport. */
export const cliSidecarTransport = new SidecarTransportProxy()

/** Make {@link cliSidecarTransport} the process transport. Idempotent. */
export function installCliSidecarTransport(): void {
  setTransport(cliSidecarTransport)
}

export interface SidecarLeaseOptions {
  /** Runtime-service authority for the leasing session's worker tools. */
  workerToolAdmission?: { sessionId: string; admit: WorkerToolAdmitter }
  /**
   * Stop waiting for the sidecar and give the lease back. A start nobody else
   * is waiting for is stopped with it, and its process has exited before the
   * acquire rejects.
   */
  signal?: AbortSignal
}

export interface CliSidecarLease extends SidecarBootstrap {
  /** Shared bootstraps track the process generation their session belongs to. */
  isCurrent?(): boolean
}

interface Running {
  boot: Promise<SidecarBootstrap>
  /** Stops a start that is still in progress. */
  starting: AbortController
  leases: number
  exited: boolean
  admitters: Map<string, WorkerToolAdmitter>
}

let running: Running | null = null

/**
 * Lease the process's sidecar, starting it (in `cwd`, the first session's
 * workspace; every send carries its own) when none is running. The lease's
 * `shutdown` releases it; the last one stops the sidecar.
 */
export async function acquireCliSidecar(
  cwd: string,
  options: SidecarLeaseOptions = {},
  start: (options: BootstrapOptions) => Promise<SidecarBootstrap> = bootstrapSidecar
): Promise<CliSidecarLease> {
  installCliSidecarTransport()
  options.signal?.throwIfAborted()
  if (!running || running.exited) {
    const admitters = new Map<string, WorkerToolAdmitter>()
    const starting = new AbortController()
    const next: Running = {
      leases: 0,
      exited: false,
      admitters,
      starting,
      boot: start({
        cwd,
        env: process.env,
        hostRpc: cliHostRpcHandlers(undefined, (sessionId) => admitters.get(sessionId)),
        signal: starting.signal,
      }).then((boot) => {
        boot.transport.subscribe(SIDECAR_EVENT, (payload) => {
          if ((payload as { type?: unknown } | null)?.type === "sidecar_exited") next.exited = true
        })
        if (running === next) cliSidecarTransport.attach(boot.transport)
        return boot
      }),
    }
    next.boot.catch(() => {
      if (running === next) running = null
    })
    running = next
  }
  const lease = running
  lease.leases += 1
  const worker = options.workerToolAdmission
  if (worker) lease.admitters.set(worker.sessionId, worker.admit)
  let released = false
  const release = async () => {
    if (released) return
    released = true
    if (worker && lease.admitters.get(worker.sessionId) === worker.admit)
      lease.admitters.delete(worker.sessionId)
    lease.leases -= 1
    if (lease.leases > 0) return
    if (running === lease) {
      running = null
      // A deliberate stop is not a crash: stop forwarding before it exits.
      cliSidecarTransport.attach(null)
    }
    // The last owner may leave while the process is still starting. Stop the
    // start and wait for it: a failed one has reaped its own child.
    lease.starting.abort(new Error("the last session left before the sidecar was ready"))
    const boot = await lease.boot.catch(() => undefined)
    // A crashed process is already gone. Its non-zero exit must not prevent
    // the former owners from acquiring the replacement.
    if (!lease.exited) await boot?.shutdown()
  }
  let boot: SidecarBootstrap
  try {
    boot = await unlessAborted(lease.boot, options.signal)
  } catch (error) {
    await release()
    throw error
  }
  return {
    transport: boot.transport,
    isCurrent: () => !released && running === lease && !lease.exited,
    shutdown: release,
  }
}
