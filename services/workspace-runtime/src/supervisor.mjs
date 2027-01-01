/**
 * Process supervisor for spawning, monitoring, and streaming I/O from workspace agent child processes.
 */

import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { authorizeRuntimeOperation, resolveMemberRuntimePartition } from "./member-partition.mjs"

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

const INHERITED_AGENT_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SHELL",
  "USER",
  "LOGNAME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "COGNIA_PORT",
  "COGNIA_PORT_COUNT",
  "PORT",
]

function agentBaseEnv(hostEnv) {
  return Object.fromEntries(
    INHERITED_AGENT_ENV_KEYS.flatMap((key) =>
      typeof hostEnv[key] === "string" ? [[key, hostEnv[key]]] : []
    )
  )
}

// A record in one of these states owns no process any more: its id may be
// reused by a new spawn, and kill/killAll have nothing left to wait for.
const TERMINAL_STATES = new Set(["stopped", "failed"])

function supervisorError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

// One consumer per run. Only a subsequent cursor acknowledges a batch, so a
// lost HTTP response can be retried without losing the final bytes or exit.
class AgentOutput {
  id = randomUUID()
  pending = []
  sequence = 0
  bytes = 0
  waiters = new Set()

  publish(event, child) {
    this.pending.push({ ...event, sequence: ++this.sequence })
    if (event.data) this.bytes += Buffer.byteLength(event.data)
    if (child && (this.bytes >= 1024 * 1024 || this.pending.length >= 512)) {
      child.stdout.pause()
      child.stderr.pause()
    }
    for (const wake of this.waiters) wake()
  }

  async read(after, child) {
    const count = this.pending.findIndex((event) => event.sequence > after)
    for (const event of this.pending.splice(0, count < 0 ? this.pending.length : count)) {
      if (event.data) this.bytes -= Buffer.byteLength(event.data)
    }
    if (this.pending.length) return this.pending.slice()
    if (!child) return []
    child.stdout.resume()
    child.stderr.resume()
    await new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, 1000)
      this.waiters.add(done)
    })
    return this.pending.slice()
  }
}

/**
 * Runs external-agent processes inside the workspace runtime container.
 *
 * Lifecycle per id: `starting → running → stopping → stopped`, or `failed`
 * when the process never started or its process group survived SIGKILL. The
 * id is reserved before the first await, so a concurrent spawn of the same id
 * is refused and a kill that arrives while the start is still resolving its
 * working directory cancels that start instead of missing it.
 *
 * Each agent leads its own process group (`detached`), and stopping it means
 * the whole group: a kill, and the agent's own exit, terminate every
 * descendant still in the group (SIGTERM, then SIGKILL after `killGraceMs`)
 * before the record reaches `stopped` and the `exit` event is published. A
 * descendant that calls setsid() itself leaves the group and is out of reach,
 * as with any process-group supervisor. On Windows (never the runtime image)
 * the tree is signalled with `taskkill /T` while the agent is alive; after the
 * agent exits on its own there is no group to enumerate.
 */
export class AgentSupervisor {
  constructor({
    workspaceRoot = process.cwd(),
    onEvent = () => {},
    hostEnv = process.env,
    killGraceMs = 5_000,
    reapPollMs = 25,
    platform = process.platform,
    deploymentMode = hostEnv.COGNIA_DEPLOYMENT_MODE ?? "single-user",
    partitionBaseDir = hostEnv.COGNIA_WORKSPACE_PARTITIONS_DIR ??
      path.join(path.resolve(workspaceRoot), ".partitions"),
  } = {}) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.onEvent = onEvent
    this.baseEnv = agentBaseEnv(hostEnv)
    this.killGraceMs = killGraceMs
    this.reapPollMs = reapPollMs
    this.platform = platform
    this.multiTenant = /^(multi[-_]?tenant|cloud)$/i.test(String(deploymentMode).trim())
    this.partitionBaseDir = path.resolve(partitionBaseDir)
    this.agents = new Map()
    this.completed = new Set()
    this.closing = false
  }

  resolveMemberPartition(coords) {
    return resolveMemberRuntimePartition({
      baseDir: this.partitionBaseDir,
      mode: this.multiTenant ? "multi-tenant" : "single-user",
      ...coords,
    })
  }

  async spawn({
    id,
    command,
    args = [],
    env = {},
    cwd = this.workspaceRoot,
    outputStream = false,
    rawStdout = false,
    partition = null,
    partitionTicket = null,
  } = {}) {
    if (typeof id !== "string" || id.length === 0) {
      throw supervisorError("agent_id_required", "agent id is required")
    }
    if (
      typeof command !== "string" ||
      command.length === 0 ||
      !Array.isArray(args) ||
      args.some((arg) => typeof arg !== "string") ||
      typeof cwd !== "string"
    ) {
      throw supervisorError("agent_input_invalid", "agent command, args or cwd is invalid")
    }
    if (this.closing) {
      throw supervisorError("agent_supervisor_closing", "agent supervisor is shutting down")
    }
    if (this.multiTenant || partition) {
      const resolved = this.resolveMemberPartition(partition ?? {})
      if (this.multiTenant && !partitionTicket) {
        throw supervisorError(
          "runtime_ticket_required",
          "Multi-tenant agent spawn requires an audience-bound partitionTicket"
        )
      }
      if (this.multiTenant) {
        // Multi-tenant agents enter through the Host sandbox and its ledger.
        // A caller-supplied ticket cannot activate local Node process execution.
        throw supervisorError("sandbox_required", "member execution requires a Host sandbox")
      }
      if (partitionTicket) {
        const verdict = authorizeRuntimeOperation({
          audience: partitionTicket.audience,
          operation: "agent.spawn",
          ticketPartitionKey: partitionTicket.partitionKey,
          targetPartitionKey: resolved.partitionKey,
          ticketRevoked: Boolean(partitionTicket.revoked),
          expiresAtMs: partitionTicket.expiresAtMs,
        })
        if (!verdict.allowed) {
          throw supervisorError(verdict.code, `Multi-tenant agent spawn refused: ${verdict.code}`)
        }
      }
      env = {
        ...env,
        HOME: resolved.rootDir,
        TMPDIR: resolved.tmpDir,
        COGNIA_MEMBER_PARTITION_KEY: resolved.partitionKey,
      }
    }
    const previous = this.agents.get(id)
    if (previous && !TERMINAL_STATES.has(previous.state)) {
      throw supervisorError("agent_already_running", `agent ${id} already running`)
    }
    this.completed.delete(id)
    clearTimeout(previous?.expiry)
    const record = {
      id,
      output: outputStream ? new AgentOutput() : null,
      state: "starting",
      pid: null,
      exitCode: null,
      signal: null,
      error: null,
      child: null,
      started: false,
      leaderExited: false,
      stopRequested: false,
      stopping: null,
      settled: false,
      resolveDone: () => {},
      done: null,
    }
    record.done = new Promise((resolve) => {
      record.resolveDone = resolve
    })
    this.agents.set(id, record)
    try {
      const resolvedCwd = await this.resolveCwd(cwd)
      if (record.stopRequested) {
        throw supervisorError(
          "agent_stopped_while_starting",
          `agent ${id} was stopped while starting`
        )
      }
      const child = spawn(command, args, {
        cwd: resolvedCwd,
        // Runtime authentication and orchestration variables must never cross
        // into an untrusted external-agent process. Agent-specific credentials
        // are supplied explicitly by the spawn request.
        env: { ...this.baseEnv, ...env },
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        // Its own process group, so a stop reaches every descendant.
        detached: this.platform !== "win32",
        windowsHide: true,
      })
      record.child = child
      record.closed = new Promise((resolve) => child.once("close", resolve))
      record.pid = child.pid ?? null
      child.on("error", (error) => {
        record.error = error
      })
      if (!(outputStream && rawStdout)) child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (data) =>
        this.publish(record, {
          type: "stdout",
          agentId: id,
          ...(Buffer.isBuffer(data)
            ? { data: data.toString("base64"), encoding: "base64" }
            : { data }),
        })
      )
      child.stderr.on("data", (data) => this.publish(record, { type: "stderr", agentId: id, data }))
      child.once("exit", (code, signal) => {
        record.exitCode = code
        record.signal = signal
        record.leaderExited = true
        void this.onLeaderExit(record)
      })
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve)
        child.once("error", (error) =>
          reject(
            supervisorError("agent_start_failed", `agent ${id} did not start: ${error.message}`)
          )
        )
      })
      record.started = true
    } catch (error) {
      // The process never started (bad cwd, ENOENT, EACCES, or a kill during
      // the start): settle now, because no `exit` event will ever arrive.
      this.settle(record, record.stopRequested ? "stopped" : "failed")
      throw error
    }
    if (record.stopRequested) {
      await record.done
      throw supervisorError(
        "agent_stopped_while_starting",
        `agent ${id} was stopped while starting`
      )
    }
    if (record.state === "starting") {
      record.state = "running"
      this.publish(record, { type: "state", agentId: id, state: "running" })
    }
    return record.output ? { ...this.status(id), streamId: record.output.id } : this.status(id)
  }

  publish(record, event) {
    if (record.output) record.output.publish(event, record.draining ? null : record.child)
    else this.onEvent(event)
  }

  async events({ id, streamId, after }) {
    const record = this.agents.get(id)
    if (!record?.output || record.output.id !== streamId) {
      throw supervisorError("agent_stream_gone", "agent output stream has expired or been replaced")
    }
    if (record.settled && after >= record.output.sequence) {
      this.retainStatus(record)
      return []
    }
    return record.output.read(after, record.child)
  }

  async send(id, message, streamId) {
    if (typeof message !== "string") {
      throw supervisorError("agent_input_invalid", "agent message must be a string")
    }
    const record = this.requireRunning(id)
    if (streamId && record.output?.id !== streamId) {
      throw supervisorError("agent_stream_gone", "agent run has been replaced")
    }
    const framed = message.endsWith("\n") ? message : `${message}\n`
    await new Promise((resolve, reject) => {
      record.child.stdin.write(framed, (error) => (error ? reject(error) : resolve()))
    })
  }

  /**
   * Stop one agent and resolve only once its whole process group is gone (or
   * has been declared `failed` after surviving SIGKILL). A start still in
   * progress is cancelled.
   */
  async kill(id, streamId) {
    const record = this.agents.get(id)
    if (!record || record.settled) return
    if (streamId && record.output?.id !== streamId) return
    record.stopRequested = true
    if (record.state !== "stopping") {
      record.state = "stopping"
      this.publish(record, { type: "state", agentId: id, state: "stopping" })
    }
    if (record.child && record.pid !== null && !record.leaderExited) {
      const gone = await this.stopGroup(record)
      if (!gone) this.settle(record, "failed")
    }
    await record.done
  }

  async killAll({ internalShutdown = false } = {}) {
    if (this.multiTenant && !internalShutdown) {
      const verdict = authorizeRuntimeOperation({
        audience: "agent",
        operation: "agent.kill-all",
        ticketPartitionKey: "multi-tenant",
        targetPartitionKey: "multi-tenant",
      })
      if (!verdict.allowed) {
        throw supervisorError(
          verdict.code,
          "agent.kill-all is forbidden in multi-tenant workspace runtime"
        )
      }
    }
    await Promise.all([...this.agents.keys()].map((id) => this.kill(id)))
  }

  /** Runtime shutdown: refuse new agents, then stop every running one. */
  async close() {
    this.closing = true
    await this.killAll({ internalShutdown: true })
  }

  status(id) {
    const record = this.agents.get(id)
    if (!record) return { id, state: "not_found", pid: null, exitCode: null }
    return { id, state: record.state, pid: record.pid, exitCode: record.exitCode }
  }

  list() {
    return [...this.agents.keys()].map((id) => this.status(id))
  }

  requireRunning(id) {
    const record = this.agents.get(id)
    if (!record || record.state !== "running") {
      throw supervisorError("agent_not_running", `agent ${id} is not running`)
    }
    return record
  }

  async resolveCwd(cwd) {
    const resolvedCwd = path.resolve(cwd)
    if (!isWithin(this.workspaceRoot, resolvedCwd)) {
      throw supervisorError("agent_cwd_outside_workspace", "agent cwd is outside workspace")
    }
    const [realWorkspaceRoot, realCwd] = await Promise.all([
      fs.realpath(this.workspaceRoot),
      fs.realpath(resolvedCwd).catch((error) => {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error
        throw supervisorError("agent_cwd_missing", "agent cwd does not exist")
      }),
    ])
    if (!isWithin(realWorkspaceRoot, realCwd)) {
      throw supervisorError("agent_cwd_outside_workspace", "agent cwd is outside workspace")
    }
    return resolvedCwd
  }

  // The agent process exited (on its own or because of a stop). Whatever it
  // left running in its group is part of the same run and is terminated
  // before the record is reported stopped.
  async onLeaderExit(record) {
    if (record.settled) return
    const gone = !this.groupAlive(record) || (await this.stopGroup(record))
    // Stop descendants before awaiting close: they can inherit either pipe.
    if (gone && !record.settled) {
      // Once every writer is gone only the bounded pipe tail remains.
      // A disconnected reader must not prevent close or hold up shutdown.
      record.draining = true
      record.child.stdout.resume()
      record.child.stderr.resume()
      await record.closed
    }
    this.settle(record, gone ? "stopped" : "failed")
  }

  // One stop sequence per record, shared by kill and onLeaderExit.
  stopGroup(record) {
    if (!record.stopping) {
      record.stopping = (async () => {
        this.signalGroup(record, "SIGTERM")
        if (await this.waitGroupGone(record, this.killGraceMs)) return true
        this.signalGroup(record, "SIGKILL")
        return this.waitGroupGone(record, this.killGraceMs)
      })()
    }
    return record.stopping
  }

  async waitGroupGone(record, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (record.settled) return true
      if (record.leaderExited && !this.groupAlive(record)) return true
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, this.reapPollMs))
    }
  }

  groupAlive(record) {
    if (record.pid === null) return false
    if (this.platform === "win32") return !record.leaderExited
    try {
      process.kill(-record.pid, 0)
      return true
    } catch (error) {
      return error?.code === "EPERM"
    }
  }

  signalGroup(record, signal) {
    if (record.pid === null) return
    if (this.platform === "win32") {
      if (record.leaderExited) return
      const args = ["/pid", String(record.pid), "/T"]
      if (signal === "SIGKILL") args.push("/F")
      spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true })
      return
    }
    try {
      process.kill(-record.pid, signal)
    } catch (error) {
      if (error?.code !== "ESRCH") record.error = error
    }
  }

  settle(record, state) {
    if (record.settled) return
    record.settled = true
    record.state = state
    if (record.started) {
      this.publish(record, {
        type: "exit",
        agentId: record.id,
        code: record.exitCode,
        signal: record.signal,
        ...(state === "failed" ? { state } : {}),
      })
    } else {
      this.publish(record, { type: "state", agentId: record.id, state })
    }
    record.child = null
    record.resolveDone()
    if (record.output && record.started) {
      // A departed Host cannot acknowledge exit. Bound that retention too.
      record.expiry = setTimeout(() => this.retainStatus(record), 60_000).unref()
    } else {
      this.retainStatus(record)
    }
  }

  retainStatus(record) {
    clearTimeout(record.expiry)
    record.output = null
    this.completed.add(record.id)
    if (this.completed.size > 64) {
      const oldest = this.completed.values().next().value
      this.completed.delete(oldest)
      this.agents.delete(oldest)
    }
  }
}
