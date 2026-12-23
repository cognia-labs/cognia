/**
 * The proof that opens member desktops on one Host (ADR-0276).
 *
 * Two steps, because the full check takes minutes and a proof lives for
 * minutes. `scripts/smoke/member-desktop-services.mjs --record <file>` runs
 * every check on the Host and writes down what it ran against. This command
 * then confirms that nothing in that record has changed, freezes one small
 * guest, and writes a proof that `cognia-server` accepts for four minutes. Run
 * it every two minutes. Anything that differs removes the proof, and members
 * can start no desktop until the Host is qualified again.
 *
 * Run as root on the Docker host:
 *
 *   node member-desktop-proof.mjs <record.json> <baseline.json> \
 *     <deployment-id> <proof-directory>
 */
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const exec = promisify(execFile)
const DIGEST = /^sha256:[a-f0-9]{64}$/
const PROOF_TTL_MS = 240_000
/** Compose service names whose exact image was qualified. */
export const SERVICES = ["member-volumes", "desktop-gateway", "desktop-docker-proxy"]

export async function docker(...args) {
  const { stdout } = await exec("docker", args, { timeout: 60_000, maxBuffer: 4 << 20 })
  return stdout.trim()
}

// gVisor's kernel is not in `runsc` itself but in `gvisor-bin/` beside it.
const HASH_RUNTIME = `cd /runtime && find -L "$0" gvisor-bin -type f 2>/dev/null |
  LC_ALL=C sort | xargs sha256sum`

/**
 * Everything whose change could undo what the checks showed. The runtime is
 * identified by its content: its version string survives a local rebuild.
 */
export async function facts(run, { project, desktopImage, tool, runtime = "runsc" }) {
  const info = JSON.parse(await run("info", "--format", "{{json .}}"))
  const { path, runtimeArgs = [] } = info.Runtimes?.[runtime] ?? {}
  if (!path?.startsWith("/")) throw new Error(`${runtime} must be registered by its full path`)
  const [sums, ...images] = await Promise.all([
    run(
      ...["run", "--rm", "--network=none", "-v", `${dirname(path)}:/runtime:ro`, tool],
      ...["sh", "-c", HASH_RUNTIME, basename(path)]
    ),
    ...SERVICES.map((name) => run("inspect", "-f", "{{.Image}}", `${project}-${name}-1`)),
  ])
  const files = Object.fromEntries(
    sums.split("\n").map((line) => line.trim().split(/\s+/).reverse())
  )
  if (!files[basename(path)]) throw new Error(`${path} could not be read`)
  return {
    architecture: info.Architecture,
    kernelVersion: info.KernelVersion,
    dockerVersion: info.ServerVersion,
    runtime: { files, args: runtimeArgs },
    desktopImage: desktopImage.split("@")[1],
    services: Object.fromEntries(SERVICES.map((name, index) => [name, images[index]])),
  }
}

/** How often this Host has started: a proof counts for one start only. */
export async function startOf(run, project) {
  const owner = JSON.parse(
    await run("exec", `${project}-cognia-server-1`, "cat", "/data/.cognia/volume-ownership.json")
  )
  if (owner.deploymentId !== project) throw new Error("the running Host is another deployment")
  return owner.generation
}

/** The first qualified fact that no longer holds, or `null`. */
export function drift(record, now) {
  if (record?.version !== 1 || !record.passed || !DIGEST.test(record.facts?.desktopImage)) {
    return "no passed qualification"
  }
  const flat = (value, at = "") =>
    value !== null && typeof value === "object"
      ? Object.entries(value).flatMap(([key, inner]) => flat(inner, at ? `${at}.${key}` : key))
      : [[at, value]]
  const [was, is] = [new Map(flat(record.facts)), new Map(flat(now))]
  for (const key of new Set([...was.keys(), ...is.keys()])) {
    if (was.get(key) !== is.get(key)) return `${key} changed`
  }
  return null
}

export function receipt({ record, deployment, generation, revision, provedAtMs }) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(deployment)) throw new Error("invalid deployment")
  if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error("invalid generation")
  if (!Number.isSafeInteger(revision)) throw new Error("invalid baseline")
  return {
    path: "memberDesktop",
    hostId: deployment,
    deploymentGeneration: generation,
    provider: "organization-host",
    imageDigest: record.facts.desktopImage,
    // Which qualification this rests on.
    templateDigest: `sha256:${createHash("sha256").update(JSON.stringify(record)).digest("hex")}`,
    policyDigest: `rev-${revision}`,
    kernelVersion: record.facts.kernelVersion,
    provedAtMs,
    expiresAtMs: provedAtMs + PROOF_TTL_MS,
    storageHardQuotaEnforced: true,
    localRunscMountVerified: true,
    networkOffVerified: true,
    providerFreezeAndReceiptVerified: true,
    // Assistance is another path with a proof of its own.
    perRecipientStreamRevokeVerified: false,
  }
}

/** A guest of the desktop's own image stops when told to, today. */
export async function freezes(run, { desktopImage, runtime = "runsc" }) {
  const name = `cognia-desktop-probe-${randomUUID()}`
  const paused = () => run("inspect", "-f", "{{.State.Paused}}", name)
  try {
    await run(
      ...["run", "-d", "--pull=never", "--name", name, `--runtime=${runtime}`, "--network=none"],
      ...["--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true"],
      ...["--memory=128m", "--pids-limit=32", "--log-driver=none", "--user=1000"],
      ...["--entrypoint=sleep", desktopImage, "60"]
    )
    await run("pause", name)
    if ((await paused()) !== "true") return false
    // gVisor does not reliably kill a paused container.
    await run("unpause", name)
    return (await paused()) === "false"
  } finally {
    await run("rm", "-f", name).catch(() => undefined)
  }
}

async function attest([recordFile, baselineFile, deployment, directory]) {
  if (process.platform !== "linux" || process.getuid() !== 0)
    throw new Error("run as root on Linux")
  const root = realpathSync(directory)
  const info = statSync(root)
  if (!info.isDirectory() || info.uid !== 0 || info.mode & 0o022) {
    throw new Error("the proof directory must belong to root, and only root may write to it")
  }
  const destination = join(root, "memberDesktop.json")
  const temporary = join(root, `.memberDesktop-${randomUUID()}`)
  try {
    const provedAtMs = Date.now()
    const record = JSON.parse(readFileSync(recordFile, "utf8"))
    const baseline = JSON.parse(readFileSync(baselineFile, "utf8"))
    const { desktopReference: desktopImage, runtime, tool } = record
    const changed = drift(
      record,
      await facts(docker, { project: deployment, desktopImage, tool, runtime })
    )
    if (changed) throw new Error(`qualify this Host again: ${changed}`)
    if (!(await freezes(docker, { desktopImage, runtime })))
      throw new Error("a guest did not freeze")
    const proof = receipt({
      record,
      deployment,
      generation: await startOf(docker, deployment),
      revision: baseline.revision,
      provedAtMs,
    })
    writeFileSync(temporary, JSON.stringify(proof), { flag: "wx", mode: 0o644 })
    renameSync(temporary, destination)
  } catch (error) {
    rmSync(destination, { force: true })
    throw error
  } finally {
    rmSync(temporary, { force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await attest(process.argv.slice(2))
}
