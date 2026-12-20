import type { ChildProcess, SpawnOptions } from "@cognia/plugin-contract/types/plugin/index"
import {
  runPersonalEgressOperation,
  trackPersonalEgressProcess,
} from "@/lib/execution/personal-egress"
import { getPluginConsentBroker } from "../security/consent-broker"
import { getPermissionGuard, PermissionError } from "../security/permission-guard"
import { pluginEgressContextResolver } from "./invocation-identity"
import { grantPluginPermission, invokePluginApi } from "./transport"
import { loggers } from "./logger"

interface HostChild {
  id: string
  pid: number
}

/** Keep the synchronous stream handle while consent and native launch are pending. */
export function spawnPluginProcess(
  pluginId: string,
  command: string,
  args?: string[],
  options: SpawnOptions = {}
): ChildProcess {
  const guard = getPermissionGuard()
  const permission = "process:spawn"
  guard.require(pluginId, permission, "shell.spawn")
  if (
    options.detached ||
    options.windowsHide ||
    (options.encoding && !/^utf-?8$/i.test(options.encoding))
  ) {
    throw new TypeError("Plugin processes support attached UTF-8 streams only")
  }
  const params = {
    command,
    options: {
      args: [...(args ?? options.args ?? [])],
      cwd: options.cwd,
      env: options.env && { ...options.env },
      timeout: options.timeout,
    },
  }
  const resolveSource = pluginEgressContextResolver(pluginId)
  const source = resolveSource()
  let pid: number | undefined
  let opening: Promise<HostChild> | undefined
  let disposed = options.signal?.aborted === true
  let release: Promise<void> | undefined
  let stopped = false
  let openOutputs = 2

  const launch = async () => {
    if (options.signal?.aborted || disposed) {
      throw new DOMException("Process aborted", "AbortError")
    }
    if (guard.getTier(pluginId, permission) === "confirm") {
      const allowed = await guard.checkWithConsent(pluginId, permission, getPluginConsentBroker(), {
        context: "shell.spawn",
        reason: command,
      })
      if (!allowed) throw new PermissionError("Process launch denied", pluginId, permission)
      if (disposed) throw new DOMException("Process disposed", "AbortError")
      guard.require(pluginId, permission, "shell.spawn")
      await grantPluginPermission(pluginId, permission, "user")
    }
    return runPersonalEgressOperation(
      source,
      async () => {
        if (disposed) throw new DOMException("Process disposed", "AbortError")
        guard.require(pluginId, permission, "shell.spawn")
        opening = invokePluginApi<HostChild>(pluginId, "shell:spawn", params)
        const child = await opening
        if (disposed) throw new DOMException("Process disposed", "AbortError")
        pid = child.pid
        return child
      },
      true
    )
  }
  const child = launch()
  const ready = child.then(({ pid }) => pid)
  const exited = child.then(async ({ id }) => {
    const untrack = trackPersonalEgressProcess(source, id, () => !stopped)
    try {
      return await invokePluginApi<number>(pluginId, "shell:wait", { id })
    } finally {
      stopped = true
      untrack()
      releaseIfDrained()
    }
  })
  // Both promises are public. A consumer may only read one of them or a stream.
  void ready.catch(releaseHandle)
  void exited.catch(() => undefined)

  const dispose = () => {
    disposed = true
    if (!opening) return Promise.resolve()
    return (release ??= opening
      .then(
        ({ id }) => invokePluginApi<void>(pluginId, "shell:release", { id }),
        () => undefined
      )
      .catch((error) => {
        release = undefined
        throw error
      }))
  }
  // Exit may precede trailing output. Reclaim the native slot only when
  // both readers have reached EOF or the caller has discarded their data.
  function releaseIfDrained() {
    if (stopped && openOutputs === 0) releaseHandle()
  }
  function releaseHandle() {
    // Use the handle's ledger-bound disposer so completed children are forgotten.
    if (!disposed)
      void handle
        .dispose()
        .catch((error) => loggers.manager.error("Plugin process release failed", error))
  }
  const output = (stream: "stdout" | "stderr") => {
    let closed = false
    const finish = () => {
      if (closed) return
      closed = true
      openOutputs--
      releaseIfDrained()
    }
    const decoder = new TextDecoder()
    return new ReadableStream<string>(
      {
        cancel: finish,
        async pull(controller) {
          try {
            const { id } = await child
            while (!closed) {
              const bytes = await invokePluginApi<number[] | null>(pluginId, "shell:read", {
                id,
                stream,
              })
              if (closed) return
              if (bytes === null) {
                const tail = decoder.decode()
                if (tail) controller.enqueue(tail)
                controller.close()
                finish()
                return
              }
              const text = decoder.decode(Uint8Array.from(bytes), { stream: true })
              if (text) {
                controller.enqueue(text)
                return
              }
            }
          } catch (error) {
            finish()
            throw error
          }
        },
      },
      { highWaterMark: 0 }
    )
  }
  const closeInput = async () => {
    const { id } = await child
    await invokePluginApi<void>(pluginId, "shell:write", { id, data: null })
  }
  const stdin = new WritableStream<string>({
    async write(text) {
      const inputSource = resolveSource()
      const { id } = await child
      await runPersonalEgressOperation(
        inputSource,
        async () => {
          // Each code unit uses at most 3 UTF-8 bytes. Keep a surrogate pair together.
          for (let start = 0; start < text.length;) {
            let end = Math.min(start + 16384, text.length)
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
            guard.require(pluginId, permission, "shell.write")
            await invokePluginApi(pluginId, "shell:write", { id, data: text.slice(start, end) })
            start = end
          }
        },
        true
      )
    },
    close: closeInput,
    abort: closeInput,
  })
  const handle: ChildProcess = {
    get pid() {
      if (pid === undefined) throw new Error("Await child.ready before reading the PID")
      return pid
    },
    ready,
    exited,
    stdin,
    stdout: output("stdout"),
    stderr: output("stderr"),
    kill(signal) {
      const supported =
        signal === undefined || signal === "SIGKILL" || signal === "SIGTERM" || signal === "SIGINT"
      if (!supported) {
        throw new TypeError("Only SIGKILL, SIGTERM, and SIGINT are supported")
      }
      if (disposed || pid === undefined) return handle.dispose()
      return child.then(({ id }) =>
        invokePluginApi<void>(pluginId, "shell:kill", {
          id,
          ...(signal ? { signal } : {}),
        })
      )
    },
    onExit(callback) {
      void exited
        .then(callback, () => undefined)
        .catch((error) => loggers.manager.error("Plugin process exit callback failed", error))
    },
    dispose,
  }
  const abortSignal = options.signal
  if (abortSignal) {
    const onAbort = () => {
      void handle.kill("SIGKILL").catch(() => undefined)
      void handle.dispose().catch(() => undefined)
    }
    if (abortSignal.aborted) {
      onAbort()
    } else {
      abortSignal.addEventListener("abort", onAbort, { once: true })
      void exited.finally(() => abortSignal.removeEventListener("abort", onAbort))
    }
  }
  return handle
}
