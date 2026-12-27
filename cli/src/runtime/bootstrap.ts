/**
 * Sidecar bootstrap: spawn `node claude-host.mjs`, wrap it in a
 * {@link StdioTransport}, and wait for the sidecar's `ready` line. Once
 * `./shared-sidecar` forwards the process transport to it, the desktop's
 * `runAndCaptureAssistantReply` loop runs unchanged against the local sidecar.
 *
 * `spawn` is injectable so the wiring unit-tests without launching Node.
 */

import { spawn as nodeSpawn } from "node:child_process"
import path from "node:path"
import fs from "node:fs"
import { Readable } from "node:stream"
import type { ReadableStream } from "node:stream/web"
import { StringDecoder } from "node:string_decoder"
import { stripVTControlCharacters } from "node:util"
import { fileURLToPath } from "node:url"

import { setExtensionHostFileReader } from "@/lib/browser/extension-engine"
import { redactCredentialText } from "@/lib/security/redact-credentials"
import { unlessAborted } from "@/lib/utils/abort"
import { DEFAULT_REDACTION_KEYS } from "@/packages/logging/src/redaction-patterns"

import {
  CLI_HOST_RPC_HANDLERS,
  StdioTransport,
  type HostRpcHandler,
  type WorkerToolAdmitter,
  type SidecarHandle,
} from "./stdio-transport"
import { installCodeSearchBackend } from "./code-search-backend"
import { resolveWorkspacePortEnv } from "./workspace-port-env"
import { isPackaged } from "./packaged"

/** Minimal spawned-child surface the bootstrap consumes. */
export interface SpawnedChild {
  stdin: {
    write(chunk: string): void
    end?(): unknown
    on?(event: "error", cb: (err: Error) => void): unknown
  } | null
  stdout: NodeJS.ReadableStream | null
  stderr?: NodeJS.ReadableStream | null
  on(event: "exit", cb: (code: number | null) => void): unknown
  on(event: "error", cb: (err: Error) => void): unknown
  kill(signal?: NodeJS.Signals): void
}

interface BunSubprocessLike {
  stdin: {
    write(chunk: string): unknown
    flush?(): unknown
    end?(): unknown
  }
  stdout: ReadableStream<Uint8Array>
  stderr?: ReadableStream<Uint8Array>
  exited: Promise<number>
  kill(signal?: NodeJS.Signals): void
  unref?(): void
}

type BunSpawn = (
  command: string[],
  options: {
    cwd: string
    env: Record<string, string | undefined>
    stdin: "pipe"
    stdout: "pipe"
    stderr: "pipe"
  }
) => BunSubprocessLike

export function resolveBunSpawn(runtime: { spawn?: BunSpawn } | undefined): BunSpawn | undefined {
  return typeof runtime?.spawn === "function" ? runtime.spawn.bind(runtime) : undefined
}

export type SpawnFn = (
  script: string,
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => SpawnedChild

export interface BootstrapOptions {
  /** Absolute path to `claude-host.mjs`. Defaults to {@link resolveSidecarScript}. */
  scriptPath?: string
  /** Working directory for the agent (passed per-turn anyway; used as spawn cwd fallback). */
  cwd?: string
  /** Environment for the sidecar process. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Injected spawner (tests). Defaults to the real `child_process.spawn`. */
  spawn?: SpawnFn
  /** How long to wait for the `ready` line. */
  readyTimeoutMs?: number
  /** Standalone-runtime override used by artifact tests. */
  packaged?: boolean
  /** Executable override paired with `packaged`. */
  execPath?: string
  /** `host_rpc` handlers. Defaults to {@link cliHostRpcHandlers}. */
  hostRpc?: Readonly<Record<string, HostRpcHandler>>
  /** Gives the start up: the child is killed and has exited before this rejects. */
  signal?: AbortSignal
}

export interface SidecarBootstrap {
  transport: StdioTransport
  /** Stop the sidecar and detach. Safe to call more than once. */
  shutdown(): Promise<void>
}

/** Injectable seams for {@link resolveSidecarScript} (tests). */
export interface ResolveSidecarOptions {
  /** Path of the running executable. Defaults to `process.execPath`. */
  execPath?: string
  /** Existence probe. Defaults to `fs.existsSync`. */
  exists?: (p: string) => boolean
}

/**
 * Locate `sidecar/claude-host.mjs`. Resolution order:
 *   1. `$COGNIA_SIDECAR_SCRIPT` (explicit override / bundled layout)
 *   2. a `sidecar/` dir next to the executable (packaged-binary dist layout)
 *   3. a `sidecar/` dir walked up from this module (in-repo / dev)
 */
export function resolveSidecarScript(
  env: Record<string, string | undefined> = process.env,
  opts: ResolveSidecarOptions = {}
): string {
  const exists = opts.exists ?? fs.existsSync
  const execPath = opts.execPath ?? process.execPath

  const override = env.COGNIA_SIDECAR_SCRIPT?.trim()
  if (override) return override

  // In the packaged-binary dist the sidecar ships next to the executable:
  //   <bin-dir>/sidecar/claude-host.mjs
  const adjacent = path.join(path.dirname(execPath), "sidecar", "claude-host.mjs")
  if (exists(adjacent)) return adjacent

  // Walk up from this module looking for `sidecar/claude-host.mjs`. Works in the
  // repo (cli/src/runtime → repo root) regardless of cwd.
  let dir: string
  try {
    dir = path.dirname(fileURLToPath(import.meta.url))
  } catch {
    // CJS (ts-jest) fallback — __dirname is defined there.
    dir = typeof __dirname === "string" ? __dirname : process.cwd()
  }
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "sidecar", "claude-host.mjs")
    if (exists(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(
    "could not locate sidecar/claude-host.mjs — set COGNIA_SIDECAR_SCRIPT to its absolute path"
  )
}

export { isPackaged, type PackagedRuntimeProbe } from "./packaged"

/** How to spawn the sidecar process: as a self-exec in a binary, else `node`. */
export interface SpawnTarget {
  command: string
  args: string[]
  env: Record<string, string | undefined>
}

/**
 * Resolve the command/args/env for launching the sidecar.
 *
 * Inside a packaged binary there is no system `node`, so we self-exec the binary
 * (`process.execPath`) with `COGNIA_ROLE=sidecar`, making it run the sidecar
 * host instead of the CLI. No extra args are passed, so the sidecar never sees
 * `--smoke`. In dev we run `node <script>` exactly as before.
 */
export function resolveSpawnTarget(
  script: string,
  baseEnv: Record<string, string | undefined>,
  packaged: boolean
): SpawnTarget {
  if (packaged) {
    return {
      command: process.execPath,
      args: [],
      env: { ...baseEnv, COGNIA_ROLE: "sidecar", COGNIA_SIDECAR_SCRIPT: script },
    }
  }
  return {
    command: baseEnv.COGNIA_WORKFLOW_PLUGIN_DIR ? process.execPath : "node",
    args: [script],
    env: baseEnv,
  }
}

const realSpawn: SpawnFn = (script, options) => {
  const packaged = isPackaged()
  const { command, args, env } = resolveSpawnTarget(script, options.env, packaged)
  const bunSpawn = resolveBunSpawn((globalThis as { Bun?: { spawn?: BunSpawn } }).Bun)
  if (packaged && bunSpawn) {
    return adaptBunSubprocess(
      bunSpawn([command, ...args], {
        cwd: options.cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
    )
  }
  return nodeSpawn(command, args, {
    cwd: options.cwd,
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  }) as unknown as SpawnedChild
}

/** Adapt Bun's native subprocess without letting its piped stdin close early. */
export function adaptBunSubprocess(child: BunSubprocessLike): SpawnedChild {
  const exitHandlers: Array<(code: number | null) => void> = []
  const errorHandlers: Array<(error: Error) => void> = []
  const stdinErrorHandlers: Array<(error: Error) => void> = []
  const stdout = Readable.fromWeb(child.stdout)
  const stderr = child.stderr ? Readable.fromWeb(child.stderr) : undefined
  void child.exited
    .then((code) => {
      for (const handler of exitHandlers) handler(code)
    })
    .catch((error) => {
      const normalized = error instanceof Error ? error : new Error(String(error))
      for (const handler of errorHandlers) handler(normalized)
    })

  return {
    stdin: {
      ...(child.stdin.end ? { end: () => child.stdin.end!() } : {}),
      write(chunk) {
        try {
          child.stdin.write(chunk)
          child.stdin.flush?.()
        } catch (error) {
          const normalized = error instanceof Error ? error : new Error(String(error))
          for (const handler of stdinErrorHandlers) handler(normalized)
        }
      },
      on(_event, handler) {
        stdinErrorHandlers.push(handler)
      },
    },
    stdout,
    stderr,
    on(event, handler) {
      if (event === "exit") {
        exitHandlers.push(handler as (code: number | null) => void)
      } else {
        errorHandlers.push(handler as (error: Error) => void)
      }
      return this
    },
    kill(signal) {
      try {
        child.stdin.end?.()
      } catch {
        // The child may already have closed its end of the pipe.
      }
      stdout.destroy()
      stderr?.destroy()
      child.kill(signal)
      child.unref?.()
    },
  }
}

/** Adapt a spawned child to the transport's {@link SidecarHandle}. */
function toHandle(child: SpawnedChild): SidecarHandle {
  if (!child.stdin || !child.stdout) {
    throw new Error("spawned sidecar is missing stdin/stdout pipes")
  }
  const stdin = child.stdin
  const stdout = child.stdout
  // Single teardown notifier, deduped: a crashed sidecar can fire both 'exit'
  // and an async stream 'error' — the transport must only see one.
  let exitCb: ((code: number | null) => void) | null = null
  let notified = false
  const notifyExit = (code: number | null) => {
    if (notified) return
    notified = true
    exitCb?.(code)
  }
  child.on("exit", notifyExit)
  // A sidecar crash makes the next `stdin.write` emit an asynchronous 'error'
  // (EPIPE), and a spawn fault (ENOENT) fires 'error' on the child. Without
  // these handlers Node treats them as unhandled stream errors and crashes the
  // whole CLI. Route every fault to the same teardown as a clean exit so the
  // transport rejects pending waiters / emits `sidecar_exited` instead.
  child.on("error", () => notifyExit(null))
  stdin.on?.("error", () => notifyExit(null))
  stdout.on?.("error", () => notifyExit(null))
  return {
    stdin: {
      write: (chunk) => {
        try {
          stdin.write(chunk)
        } catch {
          notifyExit(null)
        }
      },
    },
    stdout,
    onExit: (cb) => {
      exitCb = cb
    },
  }
}

/** Bounded startup-only capture. Keep draining after readiness so a verbose
 * child cannot block on its stderr pipe. Oversized lines are discarded whole:
 * truncating before redaction could expose the suffix of a credential.
 */
function startupDiagnostics(stderr: SpawnedChild["stderr"], env: NodeJS.ProcessEnv) {
  const maxLine = 2_048
  const maxTail = 8_192
  const decoder = new StringDecoder("utf8")
  const secrets = Object.entries(env)
    .filter(
      ([key, value]) =>
        value &&
        (DEFAULT_REDACTION_KEYS.some((hint) => key.toLowerCase().includes(hint)) ||
          /(?:^|_)key(?:_|$)|credential/i.test(key))
    )
    .flatMap(([, value]) => value!.split(/\r?\n/).filter(Boolean))
    .sort((a, b) => b.length - a.length)
  const sanitize = (text: string): string => {
    let safe = stripVTControlCharacters(text)
    for (const secret of secrets) safe = safe.replaceAll(secret, "[REDACTED]")
    return redactCredentialText(safe)
  }
  let collecting = true
  let pending = ""
  let oversized = false
  let tail = ""
  let ended = !stderr
  let onEnd: (() => void) | undefined
  const commitLine = () => {
    const line = oversized ? "[oversized stderr line omitted]" : sanitize(pending)
    tail += line.slice(0, maxLine) + "\n"
    while (tail.length > maxTail) tail = tail.slice(tail.indexOf("\n") + 1)
    pending = ""
    oversized = false
  }
  const consume = (text: string) => {
    let start = 0
    while (start < text.length) {
      const newline = text.indexOf("\n", start)
      const end = newline < 0 ? text.length : newline
      if (!oversized) {
        if (pending.length + end - start > maxLine) {
          pending = ""
          oversized = true
        } else pending += text.slice(start, end)
      }
      if (newline < 0) break
      commitLine()
      start = newline + 1
    }
  }
  const finish = () => {
    ended = true
    onEnd?.()
  }
  stderr?.on("data", (chunk: Buffer | string) => {
    if (collecting) consume(typeof chunk === "string" ? chunk : decoder.write(chunk))
  })
  stderr?.on("end", finish)
  stderr?.on("close", finish)
  // A closed/broken diagnostic pipe must not become an unhandled stream error.
  stderr?.on("error", finish)
  return {
    discard() {
      collecting = false
      pending = ""
      tail = ""
      secrets.length = 0
    },
    async failure(error: unknown): Promise<Error> {
      // Child 'exit' can precede the final pipe data. Give it a bounded drain
      // window; inherited descriptors or an unclosed pipe cannot hold us here.
      if (!ended)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50)
          onEnd = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      consume(decoder.end())
      if (pending || oversized) commitLine()
      const reason = sanitize(error instanceof Error ? error.message : String(error))
      const detail = tail.trim()
      // Do not attach the original error as cause: it may contain raw secrets.
      return new Error(detail ? `${reason}\nSidecar startup stderr:\n${detail}` : reason)
    },
  }
}

/**
 * The CLI's `host_rpc` handlers. `workspace.portEnv` resolves the cwd's port
 * lease through the headless Node backend's execution host. A standalone CLI has no
 * allocator, so it resolves to `{}`, which goes back as `null`. A failure is
 * thrown so the sidecar refuses the spawn instead of running without ports.
 */
export function cliHostRpcHandlers(
  resolvePortEnv: (cwd: string) => Promise<Record<string, string>> = resolveWorkspacePortEnv,
  /** The runtime-service authority of the session a call names, if it has one. */
  admitterFor?: (sessionId: string) => WorkerToolAdmitter | undefined
): Readonly<Record<string, HostRpcHandler>> {
  return Object.freeze({
    ...CLI_HOST_RPC_HANDLERS,
    "worker.admitTool": (params: unknown) => {
      if (!params || typeof params !== "object") return { allowed: false }
      const { sessionId, toolName, toolUseId } = params as Record<string, unknown>
      const admit = typeof sessionId === "string" ? admitterFor?.(sessionId) : undefined
      if (
        !admit ||
        typeof toolName !== "string" ||
        !toolName ||
        (toolUseId !== undefined && typeof toolUseId !== "string")
      )
        return { allowed: false }
      return admit(sessionId as string)
    },
    "workspace.portEnv": async (params: unknown) => {
      const cwd =
        params && typeof params === "object" ? (params as { cwd?: unknown }).cwd : undefined
      if (typeof cwd !== "string" || cwd.length === 0) {
        throw new Error("workspace.portEnv requires a cwd")
      }
      const env = await resolvePortEnv(cwd)
      return Object.keys(env).length > 0 ? env : null
    },
  })
}

/**
 * Spawn a sidecar and await readiness. Sessions do not call this: they lease
 * the process's one sidecar through `acquireCliSidecar` (`./shared-sidecar`),
 * which makes it the transport the shared execution layer uses.
 */
export async function bootstrapSidecar(opts: BootstrapOptions = {}): Promise<SidecarBootstrap> {
  const env = opts.env ?? process.env
  const packaged = opts.packaged ?? isPackaged()
  const execPath = opts.execPath ?? process.execPath
  const script = opts.scriptPath ?? (packaged ? execPath : resolveSidecarScript(env))
  const cwd = opts.cwd ?? (packaged ? process.cwd() : path.dirname(script))
  const spawn = opts.spawn ?? realSpawn

  const child = spawn(script, { cwd, env })
  let exited = false
  let exitCode: number | null = null
  const childExit = new Promise<void>((resolve) => {
    child.on("exit", (code) => {
      exited = true
      exitCode = code
      resolve()
    })
  })
  // A spawn fault reports an error and never an exit.
  let faulted = false
  child.on("error", () => {
    faulted = true
  })
  const diagnostics = startupDiagnostics(child.stderr, env)
  const transport = new StdioTransport(toHandle(child), {
    hostRpc: opts.hostRpc ?? cliHostRpcHandlers(),
  })
  setExtensionHostFileReader(async (file) => new Uint8Array(await fs.promises.readFile(file)))
  installCodeSearchBackend()

  /** Kill a child that never became usable, and wait until it is gone. */
  const reap = async () => {
    for (const [signal, graceMs] of [
      [undefined, 1_000],
      ["SIGKILL", 250],
    ] as const) {
      try {
        child.kill(signal)
      } catch {
        return // already dead
      }
      if (exited || faulted) return
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        childExit,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs)
        }),
      ])
      clearTimeout(timer)
      if (exited) return
    }
  }

  try {
    await unlessAborted(transport.whenReady(opts.readyTimeoutMs), opts.signal)
  } catch (err) {
    if (opts.signal?.aborted) {
      diagnostics.discard()
      await reap()
      throw err
    }
    const failure = await diagnostics.failure(err)
    diagnostics.discard()
    await reap()
    throw failure
  }
  diagnostics.discard()

  let shutdown: Promise<void> | undefined
  return {
    transport,
    shutdown: () =>
      (shutdown ??= (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          if (exited) {
            if (exitCode !== 0)
              throw new Error(`sidecar exited during cleanup with code ${exitCode}`)
            return
          }
          if (!child.stdin?.end) {
            try {
              child.kill()
            } catch {
              /* already gone */
            }
            return
          }
          // EOF asks the host to finish session/process cleanup. A successful
          // shutdown is the actual process exit, never a delay followed by kill.
          child.stdin.end()
          await Promise.race([
            childExit,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("sidecar cleanup did not finish within 5 seconds")),
                5_000
              )
            }),
          ])
          if (exitCode !== 0) throw new Error(`sidecar exited during cleanup with code ${exitCode}`)
        } catch (error) {
          try {
            if (!exited) child.kill()
          } catch {
            /* already gone */
          }
          throw error
        } finally {
          if (timer) clearTimeout(timer)
        }
      })()),
  }
}
