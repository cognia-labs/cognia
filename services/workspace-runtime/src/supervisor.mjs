import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"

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
  } = {}) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.onEvent = onEvent
    this.baseEnv = agentBaseEnv(hostEnv)
    this.killGraceMs = killGraceMs
    this.reapPollMs = reapPollMs
    this.platform = platform
    this.agents = new Map()
    this.closing = false
  }

  async spawn({ id, command, args = [], env = {}, cwd = this.workspaceRoot } = {}) {
    if (typeof id !== "string" || id.length === 0) {
      throw supervisorError("agent_id_required", "agent id is required")
    }
    if (this.closing) {
      throw supervisorError("agent_supervisor_closing", "agent supervisor is shutting down")
    }
    const previous = this.agents.get(id)
    if (previous && !TERMINAL_STATES.has(previous.state)) {
      throw supervisorError("agent_already_running", `agent ${id} already running`)
    }
    const record = {
      id,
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
      record.pid = child.pid ?? null
      child.on("error", (error) => {
        record.error = error
      })
      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (data) => this.onEvent({ type: "stdout", agentId: id, data }))
      child.stderr.on("data", (data) => this.onEvent({ type: "stderr", agentId: id, data }))
      child.once("exit", (code, signal) => {
        record.exitCode = code
        record.signal = signal
        record.leaderExited = true
        void this.onLeaderExit(record)
      })
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve)
        child.once("error", reject)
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
      this.onEvent({ type: "state", agentId: id, state: "running" })
    }
    return this.status(id)
  }

  async send(id, message) {
    const record = this.requireRunning(id)
    await new Promise((resolve, reject) => {
      record.child.stdin.write(message, (error) => (error ? reject(error) : resolve()))
    })
  }

  /**
   * Stop one agent and resolve only once its whole process group is gone (or
   * has been declared `failed` after surviving SIGKILL). A start still in
   * progress is cancelled.
   */
  async kill(id) {
    const record = this.agents.get(id)
    if (!record || record.settled) return
    record.stopRequested = true
    if (record.state !== "stopping") {
      record.state = "stopping"
      this.onEvent({ type: "state", agentId: id, state: "stopping" })
    }
    if (record.child && record.pid !== null && !record.leaderExited) {
      const gone = await this.stopGroup(record)
      if (!gone) this.settle(record, "failed")
    }
    await record.done
  }

  async killAll() {
    await Promise.all([...this.agents.keys()].map((id) => this.kill(id)))
  }

  /** Runtime shutdown: refuse new agents, then stop every running one. */
  async close() {
    this.closing = true
    await this.killAll()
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
    if (!record || record.state !== "running") throw new Error(`agent ${id} is not running`)
    return record
  }

  async resolveCwd(cwd) {
    const resolvedCwd = path.resolve(cwd)
    if (!isWithin(this.workspaceRoot, resolvedCwd)) {
      throw supervisorError("agent_cwd_outside_workspace", "agent cwd is outside workspace")
    }
    const [realWorkspaceRoot, realCwd] = await Promise.all([
      fs.realpath(this.workspaceRoot),
      fs.realpath(resolvedCwd),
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
      this.onEvent({
        type: "exit",
        agentId: record.id,
        code: record.exitCode,
        signal: record.signal,
        ...(state === "failed" ? { state } : {}),
      })
    } else {
      this.onEvent({ type: "state", agentId: record.id, state })
    }
    record.resolveDone()
  }
}
