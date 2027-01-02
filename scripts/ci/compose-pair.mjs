#!/usr/bin/env node
/**
 * Print a fresh owner invitation from a Host running under Compose, for the
 * real Web ↔ Headless lanes (`dual-host.yml`, `compose-e2e.yml`).
 *
 *   node scripts/ci/compose-pair.mjs <service> <device-name> [pair flags...]
 *
 * Runs `cognia-server pair --json --direct` in the service. `pair` prints a
 * `cgnp4` invitation when the Host sits in a relay room and a `cgnp3` one when
 * it does not (ADR-0170, ADR-0224 A2); the Web client redeems either, and
 * `--direct` keeps a relay-less Host from refusing. A refusal fails with the
 * Host's own reason instead of an empty payload. Run it from the Compose
 * project directory. The invitation is an owner credential: callers mask it.
 */

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"

const INVITATION = /^cgnp[34]\|[A-Za-z0-9_-]+$/

/** The invitation from `pair --json`'s stdout, or a thrown reason. */
export function invitationFromPairJson(stdout) {
  const line = String(stdout)
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("{"))
    .at(-1)
  if (!line) throw new Error("pair printed no JSON answer")
  const answer = JSON.parse(line)
  if (answer.status === "refused")
    throw new Error(`pair refused (${answer.cause}): ${answer.message}`)
  if (answer.status !== "issued" || !INVITATION.test(answer.invitation ?? ""))
    throw new Error(`pair answered without a usable invitation (status ${answer.status})`)
  return answer.invitation
}

export function pairArguments(service, deviceName, extra = []) {
  if (!service || !deviceName)
    throw new Error("usage: compose-pair.mjs <service> <device-name> [pair flags...]")
  return [
    "compose",
    "exec",
    "-T",
    service,
    "cognia-server",
    "pair",
    "--json",
    "--direct",
    "--device-name",
    deviceName,
    ...extra,
  ]
}

const execute = promisify(execFile)

async function pairOutput(file, args, cwd, run) {
  try {
    const { stdout } = await run(file, args, {
      cwd,
      encoding: "utf8",
      timeout: 45_000,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
    })
    return stdout.trim()
  } catch (error) {
    const code = error.killed ? "ETIMEDOUT" : (error.code ?? error.signal ?? "unknown")
    throw new Error(`Host pairing command failed (${code})`)
  }
}

const devices = {
  COGNIA_REAL_PAIR_PAYLOAD: "web-e2e",
  COGNIA_REAL_LIFECYCLE_PAIR_PAYLOAD: "web-e2e-lifecycle",
  COGNIA_REAL_ADMIN_PAIR_PAYLOAD: "web-e2e-admin",
  COGNIA_REAL_REVOKEE_PAIR_PAYLOAD: "web-e2e-revokee",
  COGNIA_REAL_SECOND_PAIR_PAYLOAD: "web-e2e-secondary",
  COGNIA_REAL_OIDC_MEMBER_PAIR_PAYLOAD: "member",
  COGNIA_REAL_OIDC_OWNER_PAIR_PAYLOAD: "owner",
}

export async function webHeadlessInvitation(key, env = process.env, run = execute) {
  if (!Object.hasOwn(devices, key)) throw new Error("Unknown web-headless device")
  if (env[key]) return env[key]
  const cwd = env.COGNIA_REAL_COMPOSE_DIR
  if (env.COGNIA_REAL_PAIR_MODE !== "compose" || !cwd)
    throw new Error(`${key} must be set for the web-headless suite`)

  const device = devices[key]
  if (device === "member" || device === "owner") {
    const script = path.resolve("scripts/ci/compose-person-hosts.mjs")
    const invitation = await pairOutput(process.execPath, [script, "pair", device], cwd, run)
    if (!INVITATION.test(invitation)) throw new Error("OIDC Host printed no usable invitation")
    return invitation
  }
  const secondary = key === "COGNIA_REAL_SECOND_PAIR_PAYLOAD"
  const args = pairArguments(secondary ? "cognia-server-secondary" : "cognia-server", device, [
    "--advertise-url",
    secondary
      ? (env.COGNIA_REAL_SECOND_URL ?? "https://127.0.0.1:27891")
      : (env.COGNIA_REAL_WEB_URL ?? "https://cognia.localhost"),
  ])
  return invitationFromPairJson(await pairOutput("docker", args, cwd, run))
}

if (path.basename(process.argv[1] ?? "") === "compose-pair.mjs") {
  const [service, deviceName, ...extra] = process.argv.slice(2)
  Promise.resolve()
    .then(() =>
      pairOutput("docker", pairArguments(service, deviceName, extra), process.cwd(), execute)
    )
    .then((stdout) => process.stdout.write(invitationFromPairJson(stdout) + "\n"))
    .catch((error) => {
      console.error(`[compose-pair] ${error.message}`)
      process.exitCode = 1
    })
}
