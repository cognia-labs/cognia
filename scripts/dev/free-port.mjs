#!/usr/bin/env node
/** Probe the frontend port without taking ownership of another listener. */
import { once } from "node:events"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import { Argument, Command, CommanderError } from "commander"
import { execa } from "execa"
import { z } from "zod"

class UsageError extends Error {}

const cliOptionsSchema = z.object({
  port: z.coerce
    .number({ error: "--port must be an integer between 1 and 65535" })
    .int("--port must be an integer between 1 and 65535")
    .min(1, "--port must be an integer between 1 and 65535")
    .max(65_535, "--port must be an integer between 1 and 65535"),
})

function createProgram() {
  return new Command()
    .name("node scripts/dev/free-port.mjs")
    .description("Check a TCP port without stopping other processes.")
    .configureHelp({ helpWidth: 120 })
    .configureOutput({ writeErr: () => {} })
    .showHelpAfterError()
    .exitOverride()
    .addArgument(new Argument("[port]", "TCP port to check (legacy positional form)."))
    .option("-p, --port <port>", "TCP port to check.")
    .addHelpText(
      "after",
      "\nExamples:\n  node scripts/dev/free-port.mjs\n  node scripts/dev/free-port.mjs 4000\n  node scripts/dev/free-port.mjs --port 4000\n"
    )
}

function parseCli(argv) {
  const program = createProgram()
  try {
    program.parse(argv, { from: "user" })
  } catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") return null
    if (error instanceof CommanderError) throw new UsageError(error.message)
    throw error
  }
  const positionalPort = program.args[0]
  const optionPort = program.opts().port
  if (positionalPort && optionPort) {
    throw new UsageError("Specify the port either positionally or with --port, not both")
  }
  const result = cliOptionsSchema.safeParse({ port: positionalPort ?? optionPort ?? "3000" })
  if (!result.success) throw new UsageError(result.error.issues[0].message)
  return result.data
}

/** Parse `lsof -ti` output (one PID per line) into a unique numeric PID list. */
export function parseUnixPids(stdout) {
  return uniquePids(
    String(stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => Number.parseInt(line, 10))
  )
}

/**
 * Parse `netstat -ano -p tcp` output, returning PIDs of rows that are LISTENING
 * on `:port`. The local-address column ends with `:<port>` and the PID is the
 * last whitespace-separated token.
 */
export function parseWindowsPids(stdout, port) {
  const suffix = `:${port}`
  return uniquePids(
    String(stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.includes("LISTENING"))
      .map((line) => line.split(/\s+/))
      .filter((cols) => cols.length >= 2 && (cols[1] ?? "").endsWith(suffix))
      .map((cols) => Number.parseInt(cols[cols.length - 1], 10))
  )
}

/**
 * Parse `ss -lptnH` output, returning every PID it reports. `ss` embeds the
 * owner as `users:(("next-server",pid=1234,fd=23))`; a single row may list
 * several processes. Used as the Linux fallback when `lsof` is absent.
 */
export function parseSsPids(stdout) {
  const pids = []
  const re = /pid=(\d+)/g
  let match
  while ((match = re.exec(String(stdout))) !== null) {
    pids.push(Number.parseInt(match[1], 10))
  }
  return uniquePids(pids)
}

/**
 * Parse `fuser <port>/tcp` output: a space-separated PID list (the `<port>/tcp:`
 * label is usually printed to stderr and is included in the combined command
 * output). Last-ditch Linux fallback.
 */
export function parseFuserPids(stdout) {
  return uniquePids(
    String(stdout)
      .replace(/\d+\/tcp:?/g, " ")
      .split(/\s+/)
      .map((token) => Number.parseInt(token, 10))
  )
}

function uniquePids(pids) {
  return [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]
}

/** Default runner: execute a command, returning combined output; "" on any failure. */
async function defaultExec(command, args) {
  try {
    const result = await execa(command, args, { all: true, reject: false })
    return result.all ?? ""
  } catch {
    return ""
  }
}

/** Only web-headless --force requests termination. Report failed signals to its caller. */
async function defaultKill(pid, platform) {
  if (platform === "win32") {
    await execa("taskkill", ["/F", "/PID", String(pid)])
  } else {
    process.kill(pid, "SIGKILL")
  }
}

/**
 * List PIDs currently LISTENING on `port` for the given platform.
 *
 * Windows uses `netstat`. POSIX prefers `lsof` (present on macOS and most
 * Linux), but minimal Linux environments (containers, CI images) often ship
 * without it, so we cascade `lsof → ss → fuser` and return the first tool that
 * yields any PID. Each tool is tried independently; a missing binary just
 * produces empty output via `defaultExec` and we fall through. Command names
 * and arguments stay separate, so an invalid CLI value can never become shell
 * syntax.
 */
export async function findListenerPids(
  port,
  { platform = process.platform, exec = defaultExec } = {}
) {
  if (platform === "win32") {
    return parseWindowsPids(await exec("netstat", ["-ano", "-p", "tcp"]), port)
  }
  // -t = terse (PID only), restrict to LISTEN sockets.
  const viaLsof = parseUnixPids(await exec("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"]))
  if (viaLsof.length > 0) return viaLsof
  const viaSs = parseSsPids(await exec("ss", ["-lptnH", "sport", "=", `:${port}`]))
  if (viaSs.length > 0) return viaSs
  return parseFuserPids(await exec("fuser", [`${port}/tcp`]))
}

function occupiedPort(port) {
  return new Error(
    `:${port} is already in use. Stop its owning session before starting development.`
  )
}

/** Only the explicit web-headless --force action may stop discovered listeners. */
export async function freePort(
  port,
  {
    force = false,
    platform = process.platform,
    exec = defaultExec,
    kill = defaultKill,
    log = console.log,
  } = {}
) {
  const pids = await findListenerPids(port, { platform, exec })
  if (pids.length === 0) {
    log(`[free-port] :${port} is free.`)
    return { killed: [] }
  }
  if (!force) throw occupiedPort(port)
  for (const pid of pids) await kill(pid, platform)
  log(`[free-port] killed ${pids.length} stale listener(s) on :${port} (pid ${pids.join(", ")}).`)
  return { killed: pids }
}

/** macOS permits a wildcard bind alongside a loopback-only listener. Check both. */
export async function checkPort(port) {
  for (const host of ["127.0.0.1", "::1", undefined]) {
    const probe = createServer((socket) => socket.destroy())
    probe.listen({ port, host })
    try {
      await once(probe, "listening")
    } catch (error) {
      if (host === "::1" && ["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code)) continue
      if (error.code !== "EADDRINUSE") throw error
      throw occupiedPort(port)
    }
    probe.close()
    await once(probe, "close")
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parseCli(process.argv.slice(2))
    if (options) await checkPort(options.port)
  } catch (error) {
    console.error(`[free-port] ${error.message}`)
    process.exitCode = 1
  }
}
