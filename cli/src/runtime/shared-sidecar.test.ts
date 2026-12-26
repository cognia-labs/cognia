import { PassThrough } from "node:stream"

import { transport as installedTransport } from "@/lib/tauri"

import type { BootstrapOptions, SidecarBootstrap } from "./bootstrap"
import { COMMAND, SIDECAR_EVENT } from "./protocol"
import {
  acquireCliSidecar,
  cliSidecarTransport,
  installCliSidecarTransport,
} from "./shared-sidecar"
import { StdioTransport } from "./stdio-transport"

/** A sidecar process stand-in behind a real StdioTransport. */
function fakeSidecar(options: BootstrapOptions) {
  const stdout = new PassThrough()
  const writes: unknown[] = []
  let onExit: (code: number | null) => void = () => {}
  const transport = new StdioTransport(
    {
      stdin: { write: (chunk: string) => void writes.push(JSON.parse(chunk)) },
      stdout,
      onExit: (cb) => {
        onExit = cb
      },
    },
    { hostRpc: options.hostRpc }
  )
  const shutdown = jest.fn(async () => onExit(0))
  return {
    boot: { transport, shutdown } satisfies SidecarBootstrap,
    writes,
    emit: (frame: unknown) => stdout.write(JSON.stringify(frame) + "\n"),
    crash: () => onExit(1),
  }
}

function harness() {
  const started: Array<ReturnType<typeof fakeSidecar>> = []
  const start = jest.fn(async (options: BootstrapOptions) => {
    const sidecar = fakeSidecar(options)
    started.push(sidecar)
    return sidecar.boot
  })
  return { start, started }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe("the CLI's shared sidecar (S02)", () => {
  it("runs one sidecar for every session and keeps the process transport on it", async () => {
    const { start, started } = harness()
    // A listener the TUI registers before any sidecar exists still hears it.
    installCliSidecarTransport()
    const heard: unknown[] = []
    const stop = installedTransport.subscribe(SIDECAR_EVENT, (frame) => heard.push(frame))

    const a = await acquireCliSidecar("/a", {}, start)
    const b = await acquireCliSidecar("/b", {}, start)
    expect(start).toHaveBeenCalledTimes(1)
    expect(installedTransport).toBe(cliSidecarTransport)
    expect(b.transport).toBe(a.transport)

    await installedTransport.call(COMMAND.INTERRUPT, { sessionId: "s-a" })
    started[0]!.emit({ type: "mcp_log", sessionId: "s-a", message: "hello" })
    await tick()
    expect(started[0]!.writes).toContainEqual(expect.objectContaining({ sessionId: "s-a" }))
    expect(heard).toContainEqual(expect.objectContaining({ type: "mcp_log", sessionId: "s-a" }))

    await a.shutdown()
    expect(started[0]!.boot.shutdown).not.toHaveBeenCalled()
    await b.shutdown()
    expect(started[0]!.boot.shutdown).toHaveBeenCalledTimes(1)
    // A deliberate stop is not reported as a crash.
    expect(heard).not.toContainEqual({ type: "sidecar_exited" })
    stop()
  })

  it("answers each session's worker admission with its own authority", async () => {
    const { start, started } = harness()
    const admitA = jest.fn(() => ({ allowed: true, leaseTtlMs: 1 }))
    const admitB = jest.fn(() => ({ allowed: true, leaseTtlMs: 2 }))
    const a = await acquireCliSidecar(
      "/a",
      { workerToolAdmission: { sessionId: "s-a", admit: admitA } },
      start
    )
    const b = await acquireCliSidecar(
      "/b",
      { workerToolAdmission: { sessionId: "s-b", admit: admitB } },
      start
    )
    const ask = (rpcId: string, sessionId: string) =>
      started[0]!.emit({
        type: "host_rpc",
        rpcId,
        method: "worker.admitTool",
        params: { sessionId, toolName: "Bash" },
      })
    ask("1", "s-a")
    ask("2", "s-b")
    await tick()
    await a.shutdown()
    ask("3", "s-a")
    await tick()
    const reply = (rpcId: string) =>
      started[0]!.writes.find((frame) => (frame as { rpcId?: string }).rpcId === rpcId)
    expect(reply("1")).toMatchObject({ ok: true, result: { allowed: true, leaseTtlMs: 1 } })
    expect(reply("2")).toMatchObject({ ok: true, result: { allowed: true, leaseTtlMs: 2 } })
    // A released session's authority is gone with it.
    expect(reply("3")).toMatchObject({ ok: true, result: { allowed: false } })
    expect(admitA).toHaveBeenCalledWith("s-a")
    expect(admitB).toHaveBeenCalledWith("s-b")
    await b.shutdown()
  })

  it("replaces a crashed sidecar on the next lease, and listeners follow it", async () => {
    const { start, started } = harness()
    installCliSidecarTransport()
    const heard: unknown[] = []
    const stop = installedTransport.subscribe(SIDECAR_EVENT, (frame) => heard.push(frame))
    const first = await acquireCliSidecar("/a", {}, start)
    expect(first.isCurrent!()).toBe(true)
    started[0]!.crash()
    expect(first.isCurrent!()).toBe(false)
    expect(heard).toContainEqual({ type: "sidecar_exited" })
    await expect(installedTransport.call(COMMAND.INTERRUPT, { sessionId: "s" })).rejects.toThrow(
      "sidecar not running"
    )

    const second = await acquireCliSidecar("/a", {}, start)
    expect(start).toHaveBeenCalledTimes(2)
    started[1]!.emit({ type: "log", level: "info", message: "restarted" })
    await tick()
    expect(heard).toContainEqual(expect.objectContaining({ message: "restarted" }))
    await first.shutdown()
    expect(started[0]!.boot.shutdown).not.toHaveBeenCalled()
    expect(second.isCurrent!()).toBe(true)
    expect(started[1]!.boot.shutdown).not.toHaveBeenCalled()
    await second.shutdown()
    expect(second.isCurrent!()).toBe(false)
    expect(started[1]!.boot.shutdown).toHaveBeenCalledTimes(1)
    stop()
  })

  it("stops a start its only session gave up on, and waits until it is gone (P01)", async () => {
    const order: string[] = []
    const start = jest
      .fn<Promise<SidecarBootstrap>, [BootstrapOptions]>()
      .mockImplementationOnce(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal!.addEventListener("abort", () => {
              order.push("kill")
              setTimeout(() => {
                order.push("exited")
                reject(signal!.reason)
              }, 5)
            })
          })
      )
      .mockImplementation(async (options) => fakeSidecar(options).boot)
    const turn = new AbortController()
    const first = acquireCliSidecar("/a", { signal: turn.signal }, start)
    const stopped = expect(first).rejects.toBe("out of time")
    turn.abort("out of time")
    await stopped
    expect(order).toEqual(["kill", "exited"])

    // Nothing of it is left for the next session.
    const lease = await acquireCliSidecar("/a", {}, start)
    expect(start).toHaveBeenCalledTimes(2)
    expect(lease.isCurrent!()).toBe(true)
    await lease.shutdown()
  })

  it("keeps a start another session still waits for", async () => {
    let ready!: () => void
    const start = jest.fn(
      (options: BootstrapOptions) =>
        new Promise<SidecarBootstrap>((resolve, reject) => {
          ready = () => resolve(fakeSidecar(options).boot)
          options.signal!.addEventListener("abort", () => reject(new Error("stopped")))
        })
    )
    const turn = new AbortController()
    const leaving = acquireCliSidecar("/a", { signal: turn.signal }, start)
    const staying = acquireCliSidecar("/b", {}, start)
    turn.abort(new Error("cancelled"))
    await expect(leaving).rejects.toThrow("cancelled")
    ready()
    const lease = await staying
    expect(start).toHaveBeenCalledTimes(1)
    expect(lease.isCurrent!()).toBe(true)
    await lease.shutdown()
  })

  it("starts nothing for a session that is already gone", async () => {
    const start = jest.fn()
    await expect(
      acquireCliSidecar("/a", { signal: AbortSignal.abort(new Error("closed")) }, start)
    ).rejects.toThrow("closed")
    expect(start).not.toHaveBeenCalled()
  })

  it("starts afresh after a sidecar that failed to start", async () => {
    const start = jest
      .fn<Promise<SidecarBootstrap>, [BootstrapOptions]>()
      .mockRejectedValueOnce(new Error("no node"))
      .mockImplementation(async (options) => fakeSidecar(options).boot)
    await expect(acquireCliSidecar("/a", {}, start)).rejects.toThrow("no node")
    const lease = await acquireCliSidecar("/a", {}, start)
    expect(start).toHaveBeenCalledTimes(2)
    await lease.shutdown()
  })

  it("reports no sidecar while none runs", async () => {
    await expect(cliSidecarTransport.call(COMMAND.SIDECAR_STATUS)).resolves.toEqual({
      ready: false,
    })
    await expect(cliSidecarTransport.call(COMMAND.INTERRUPT, {})).rejects.toThrow(
      "sidecar not running"
    )
  })
})
