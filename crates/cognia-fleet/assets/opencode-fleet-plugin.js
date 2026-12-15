// {{MARKER}}
// {{CONTRACT}}
//
// Cognia fleet monitor plugin for OpenCode 2 (the `@opencode/plugin` promise
// API: a default export `{ id, setup(ctx) }`, auto-loaded from
// `<opencode config>/plugins/`). It forwards session activity and permission
// prompts to the Cognia desktop app and delivers the island's queued prompts
// and interrupts. It fails open: a stopped Cognia never blocks an OpenCode
// turn.
//
// The Rust side (`crates/cognia-fleet/src/opencode.rs`) fills in the managed
// marker, the contract stamp and the captured environment keys.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const ENV_KEYS = /* {{ENV_KEYS}} */ []
const CONFLICT = "Session.PromptConflictError"

// The monitor's port, token and the certificate its HTTPS listener presents.
// Re-read on every call so a token rotation or a restarted Cognia is picked up.
// The listener's certificate is self-signed, so it is trusted explicitly
// (Bun's `fetch` `tls.ca`) rather than by turning verification off.
function loadConfig() {
  try {
    const base = process.env.COGNIA_HOME || join(homedir(), ".cognia")
    const cfg = JSON.parse(readFileSync(join(base, "agent-monitor.json"), "utf8"))
    if (!cfg || !cfg.port || !cfg.token || !cfg.caPath) return null
    return { port: cfg.port, token: cfg.token, ca: readFileSync(cfg.caPath, "utf8") }
  } catch {
    return null
  }
}

function capturedEnv() {
  const out = {}
  for (const key of ENV_KEYS) if (process.env[key]) out[key] = process.env[key]
  return out
}

// POST to the monitor. Resolves the parsed body, `null` for an empty answer,
// or `undefined` when the request failed (transport, HTTP error, timeout).
async function request(cfg, path, body, timeoutMs, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const abort = () => controller.abort()
  signal?.addEventListener("abort", abort, { once: true })
  try {
    const res = await fetch(`https://127.0.0.1:${cfg.port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cognia-Fleet-Token": cfg.token },
      body: JSON.stringify(body),
      signal: controller.signal,
      tls: { ca: cfg.ca },
    })
    if (!res.ok) return undefined
    const text = await res.text()
    return text ? JSON.parse(text) : null
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

function envelope(event, payload) {
  return { agent: "opencode", event, pid: process.pid, ppid: 0, env: capturedEnv(), payload }
}

// What this OpenCode exposes to plugins. Questions are OpenCode forms, and
// the plugin API has no call that answers one, so the island shows them as
// waiting for input but cannot answer them.
function runtimeCapabilities(ctx) {
  const prompt = typeof ctx.session?.prompt === "function"
  const interrupt = typeof ctx.session?.interrupt === "function"
  return {
    sendMessage: prompt,
    interrupt,
    interruptMode: interrupt ? "v2" : null,
    answersQuestions: false,
    questionMode: null,
  }
}

// How a failed delivery settles. A tagged error is OpenCode's own answer, so
// the command did not land: a message-id conflict waits for a person,
// anything else is refused for good. An untagged failure may have happened
// after OpenCode admitted the prompt, so its outcome is unknown.
function nackKind(error) {
  const tag = error && typeof error === "object" ? error._tag : undefined
  if (tag === CONFLICT) return "conflict"
  if (typeof tag === "string") return "rejected"
  return "unknown"
}

function errorText(error) {
  if (error && typeof error === "object") {
    if (typeof error._tag === "string") return error._tag
    if (typeof error.message === "string") return error.message
  }
  return String(error)
}

// Deliver one command. A prompt goes in under the message id the outbox
// minted when it was queued: OpenCode admits a repeated id in the same session
// once and answers a repeat with the message it already holds, so a delivery
// whose acknowledgement was lost is sent again without a second message.
function deliver(ctx, command) {
  if (command.kind === "interrupt") {
    return ctx.session.interrupt({ sessionID: command.sessionId })
  }
  return ctx.session.prompt({
    sessionID: command.sessionId,
    id: command.messageId,
    text: command.text || "",
    delivery: "queue",
  })
}

async function settle(cfg, command, error, result) {
  if (error === undefined) {
    await request(
      cfg,
      "/api/fleet/opencode/commands/ack",
      { id: command.id, result: result ?? null },
      5000
    )
    return
  }
  await request(
    cfg,
    "/api/fleet/opencode/commands/nack",
    {
      id: command.id,
      generation: command.leaseGeneration,
      kind: nackKind(error),
      error: errorText(error),
    },
    5000
  )
  // A lost settlement leaves the lease to lapse; the outbox then redelivers
  // the prompt under the same message id.
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })

const fleetPlugin = {
  id: "cognia.fleet",
  setup: async (ctx) => {
    const cwd = ctx.location?.directory || process.cwd()
    const stop = new AbortController()
    const seen = new Set()
    const capabilities = runtimeCapabilities(ctx)
    const pendingPermissions = new Map()
    let announcedToken = null

    const fire = (event, payload) => {
      const cfg = loadConfig()
      if (!cfg) return
      void request(cfg, "/api/fleet/hook", envelope(event, { cwd, ...payload }), 400)
    }

    const announce = async (cfg) => {
      if (announcedToken === cfg.token) return
      const accepted = await request(
        cfg,
        "/api/fleet/hook",
        envelope("Capabilities", { cwd, ...capabilities }),
        1000,
        stop.signal
      )
      if (accepted !== undefined) announcedToken = cfg.token
    }

    // Long-poll the monitor for the island's queued commands for the sessions
    // this OpenCode has shown. A stopped Cognia answers nothing and the loop
    // idles.
    const runCommandLoop = async () => {
      while (!stop.signal.aborted) {
        const cfg = loadConfig()
        if (cfg) await announce(cfg)
        if (stop.signal.aborted) return
        if (!cfg || seen.size === 0) {
          await sleep(3000, stop.signal)
          continue
        }
        // `pid` names this server, so its poll keeps its own controls live.
        const polled = await request(
          cfg,
          "/api/fleet/opencode/commands",
          { session_ids: Array.from(seen), pid: process.pid },
          25000,
          stop.signal
        )
        if (stop.signal.aborted) return
        const commands = (polled && polled.commands) || []
        if (polled === undefined) await sleep(3000, stop.signal)
        for (const command of commands) {
          if (stop.signal.aborted) return
          let failure
          let result
          try {
            result = await deliver(ctx, command)
          } catch (error) {
            failure = error ?? new Error("delivery failed")
          }
          await settle(cfg, command, failure, result)
        }
      }
    }

    // A permission prompt: ask the island and answer OpenCode with its
    // decision. A reply from anywhere else (the TUI) ends the wait.
    const askPermission = async (request_) => {
      const cfg = loadConfig()
      if (!cfg) return
      const waiting = new AbortController()
      pendingPermissions.set(request_.id, waiting)
      try {
        const decision = await request(
          cfg,
          "/api/fleet/hook",
          envelope("PermissionRequest", {
            cwd,
            session_id: request_.sessionID,
            tool_name: request_.action,
            tool_input: { resources: request_.resources ?? [] },
          }),
          25000,
          waiting.signal
        )
        if (waiting.signal.aborted || !decision) return
        if (decision.status !== "allow" && decision.status !== "deny") return
        await ctx.permission.reply({
          sessionID: request_.sessionID,
          requestID: request_.id,
          decision: decision.status === "allow" ? "once" : "reject",
        })
      } catch {
        // Already answered elsewhere, or OpenCode went away: its own prompt stands.
      } finally {
        pendingPermissions.delete(request_.id)
      }
    }

    const onEvent = (event) => {
      const data = event.data || {}
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      switch (event.type) {
        case "session.created":
        case "session.inbox.enqueued":
          if (sessionID) seen.add(sessionID)
          return
        case "session.execution.started":
          if (!sessionID) return
          seen.add(sessionID)
          fire("session-active", { session_id: sessionID })
          return
        case "session.tool.input.started":
          if (!sessionID) return
          seen.add(sessionID)
          fire("session-active", { session_id: sessionID, tool_name: data.name })
          return
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted":
          if (sessionID) fire("session-idle", { session_id: sessionID })
          return
        case "permission.asked":
          if (!sessionID || typeof data.id !== "string") return
          seen.add(sessionID)
          void askPermission(data)
          return
        case "permission.replied":
          pendingPermissions.get(data.requestID)?.abort()
          if (sessionID) fire("session-active", { session_id: sessionID })
          return
        case "form.created": {
          const form = data.form || {}
          if (typeof form.sessionID !== "string") return
          seen.add(form.sessionID)
          fire("Notification", {
            session_id: form.sessionID,
            notification_type: "idle_prompt",
            message: typeof form.title === "string" ? form.title : "",
          })
          return
        }
        case "form.replied":
        case "form.cancelled":
          if (sessionID) fire("session-active", { session_id: sessionID })
          return
        default:
          return
      }
    }

    const runEventLoop = async () => {
      while (!stop.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: stop.signal })) onEvent(event)
        } catch {
          // The stream overflowed or OpenCode restarted it; subscribe again.
        }
        if (!stop.signal.aborted) await sleep(1000, stop.signal)
      }
    }

    // The command loop announces the capabilities before its first poll.
    void runEventLoop()
    void runCommandLoop()

    return () => {
      stop.abort()
      for (const waiting of pendingPermissions.values()) waiting.abort()
    }
  },
}

export default fleetPlugin
