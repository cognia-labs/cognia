#!/usr/bin/env node
/**
 * Smoke for the two services beside member desktops (ADR-0276): the encrypted
 * volumes and the desktop gateway, started from the shipped compose overlay on
 * a real Docker daemon, with guests under gVisor.
 *
 * It answers what unit tests cannot: whether a closed volume shows plaintext,
 * whether a full one takes space from the Host, and what a guest can reach.
 * The Host's addresses and the internet are also tried from the Host, so a
 * closed port is not mistaken for isolation; the other desktop is reached
 * through the gateway later. It does not qualify a
 * Host for desktops; that is WP8 of the plan.
 *
 *   node scripts/smoke/member-desktop-services.mjs \
 *     --volumes-image <image> --gateway-image <image> \
 *     [--runtime runsc] [--tool-image debian:bookworm-slim] \
 *     [--allowed-domain example.com]
 *
 * The daemon needs the runtime, dm-crypt and Docker 28 or newer. Everything the
 * smoke makes carries a random instance name and is removed at the end.
 */

import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"

const exec = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const SERVER_UID = "10001"
const MIB = 1024 * 1024

const { values: options } = parseArgs({
  options: {
    "volumes-image": { type: "string" },
    "gateway-image": { type: "string" },
    runtime: { type: "string", default: "runsc" },
    "tool-image": { type: "string", default: "debian:bookworm-slim" },
    "allowed-domain": { type: "string", default: "example.com" },
  },
})
if (!options["volumes-image"] || !options["gateway-image"]) {
  console.error("--volumes-image and --gateway-image are required")
  process.exit(2)
}

const run = `md-smoke-${randomBytes(4).toString("hex")}`
const project = `${run}-stack`
const hostDir = `/var/tmp/${run}`
// Under the checkout, because a Docker VM shares the home directory, not /tmp.
const scratch = join(ROOT, ".cache", run)
const overrideFile = join(scratch, "override.yaml")
const tool = options["tool-image"]

async function docker(args, { input, fails = false } = {}) {
  const child = exec("docker", args, { maxBuffer: 16 * MIB, timeout: 60_000 })
  if (input !== undefined) child.child.stdin.end(input)
  try {
    const { stdout } = await child
    if (fails) throw new Error(`expected to fail: docker ${args.join(" ")}`)
    return stdout.trim()
  } catch (error) {
    if (fails && typeof error.code === "number") return `${error.stdout}${error.stderr}`.trim()
    throw error
  }
}

const composeEnv = {
  ...process.env,
  COGNIA_INSTANCE: run,
  COGNIA_MEMBER_VOLUMES_IMAGE: options["volumes-image"],
  COGNIA_DESKTOP_GATEWAY_IMAGE: options["gateway-image"],
  COGNIA_MEMBER_VOLUMES_DIR: hostDir,
  COGNIA_MEMBER_VOLUME_SIZE_MIB: "64",
  COGNIA_MEMBER_VOLUMES_RESERVE_MIB: "1024",
  COGNIA_MEMBER_VOLUMES_MASTER_KEY_FILE: join(scratch, "master-key"),
}
const compose = (...args) =>
  exec(
    "docker",
    [
      "compose",
      "-p",
      project,
      "-f",
      join(ROOT, "deploy/compose/compose.member-desktop.yaml"),
      "-f",
      overrideFile,
      "--profile",
      "server",
      ...args,
    ],
    { env: composeEnv, timeout: 90_000, maxBuffer: 16 * MIB }
  )

const failures = []
function check(name, passed, detail) {
  console.log(`${passed ? "ok  " : "FAIL"} ${name}${passed ? "" : `: ${JSON.stringify(detail)}`}`)
  if (!passed) failures.push(name)
}

// Perl's core has Unix sockets, and Debian's base image has perl.
const ASK = `use IO::Socket::UNIX; $s=IO::Socket::UNIX->new(Peer=>$ARGV[0]) or die "connect: $!";
local $/; print $s <STDIN>; $s->flush; if($ARGV[1]){$/="\\n"; print scalar <$s>; undef $/;} print <$s>;`

async function ask(service, request, { uid = SERVER_UID, tail = "" } = {}) {
  const [volume, socket] = {
    volumes: [`${run}_member_volumes_socket`, "service.sock"],
    gateway: [`${run}_desktop_gateway_socket`, "control.sock"],
  }[service]
  const args = ["run", "--rm", "-i", "--network", "none", "--user", uid, "-v", `${volume}:/s`]
  const output = await docker([...args, tool, "perl", "-e", ASK, `/s/${socket}`], {
    input: `${JSON.stringify(request)}\n${tail}`,
  })
  if (!output) return null
  const [line, ...rest] = output.split("\n")
  return { ...JSON.parse(line), tail: rest.join("\n") }
}
const volume = (op, id, more) => ask("volumes", { op, volume: id }, more)

const desktop = (name, args, command) =>
  docker([
    ...["run", "-d", "--name", `${run}-${name}`, "--runtime", options.runtime],
    ...["--user", "1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
    ...args,
    tool,
    ...command,
  ])
const inside = (name, script) =>
  docker(["exec", `${run}-${name}`, "bash", "-c", script]).catch((error) => String(error.stderr))
const remove = (name) => docker(["rm", "-f", `${run}-${name}`])
const onHost = (script, args = []) =>
  docker([
    "run",
    "--rm",
    "--network",
    "host",
    "-v",
    `${hostDir}:/v:ro`,
    ...args,
    tool,
    "bash",
    "-c",
    script,
  ])

async function checkVolumes() {
  const [a, b] = [randomBytes(16), randomBytes(16)].map((bytes) => bytes.toString("hex"))
  const marker = `plaintext-${randomBytes(12).toString("hex")}`
  const image = `/v/volumes/${a}/disk.luks`

  check("a stranger's uid gets no answer", (await volume("create", a, { uid: "4321" })) === null)
  const made = await volume("create", a)
  check("a volume is created closed", made?.volume?.state === "closed", made)
  await volume("create", b)
  const opened = await volume("open", a)
  const mount = opened?.volume?.mountPath
  check("it opens", mount === `${hostDir}/mounts/${a}`, opened)
  const again = await volume("open", a)
  check("a second open is refused", again?.error === "volume_open", again)

  const home = ["-v", `${mount}:/home/desk`, "--network", "none"]
  await desktop("writer", home, ["sleep", "600"])
  await inside("writer", `echo ${marker} > /home/desk/note; sync`)
  const mountOptions = await onHost(`grep ' /m ' /proc/mounts`, ["-v", `${mount}:/m`])
  check(
    "it is mounted nosuid,nodev",
    /nosuid/.test(mountOptions) && /nodev/.test(mountOptions),
    mountOptions
  )

  const free = () => onHost("df --output=avail -k /v | tail -1").then(Number)
  const before = await free()
  const filled = await inside(
    "writer",
    "cat /dev/zero > /home/desk/fill; stat -c %s /home/desk/fill"
  )
  const after = await free()
  check(
    "a full volume reports it is full",
    /No space left/i.test(filled + (await inside("writer", "echo x > /home/desk/more"))),
    filled
  )
  check("and takes nothing from the Host", before - after < 16 * 1024, { before, after })
  await inside("writer", "rm /home/desk/fill; sync")

  const busy = await volume("close", a)
  check("it does not close under a running desktop", busy?.error === "volume_busy", busy)
  await docker(["kill", `${project}-member-volumes-1`])
  await compose("up", "-d", "--wait", "member-volumes")
  const kept = await volume("status", a)
  check("a killed service still knows it is open", kept?.volume?.state === "open", kept)
  await remove("writer")
  const closed = await volume("close", a)
  check("it closes once the desktop is gone", closed?.volume?.state === "closed", closed)

  const leaked = await onHost(`grep -c -a ${marker} ${image} || true`)
  check("a closed volume shows no plaintext", leaked === "0", leaked)
  const size = await onHost(`stat -c '%s %b %B' ${image}`)
  const [bytes, blocks, unit] = size.split(" ").map(Number)
  check("its image was reserved in full", bytes === 64 * MIB && blocks * unit >= bytes, size)

  await volume("open", a)
  await desktop("reader", home, ["sleep", "600"])
  const note = await inside("reader", "cat /home/desk/note")
  check("the files are there after a reopen", note === marker, note)
  await remove("reader")
  const early = await volume("destroy", a)
  check("an open volume is not destroyed", early?.error === "volume_open", early)
  await volume("close", a)

  const gone = await volume("destroy", a)
  const proof = gone?.volume?.state === "destroyed" && gone.volume.keySlotsErased === true
  check("it is destroyed with its key slots", proof, gone)
  const reopened = await volume("open", a)
  check("a destroyed volume does not open", reopened?.error === "volume_destroyed", reopened)
  const left = await onHost(`ls /v/volumes/${a}`)
  check("only its record remains", left === "volume.json", left)
  const other = await volume("open", b)
  check("another member's volume is untouched", other?.volume?.state === "open", other)
  await volume("close", b)

  // The Host's master key is rotated.
  const oldKey = composeEnv.COGNIA_MEMBER_VOLUMES_MASTER_KEY_FILE
  const newKey = join(scratch, "new-master-key")
  writeFileSync(newKey, randomBytes(32).toString("hex"))
  const rekey = () =>
    compose(
      ...["run", "--rm", "-v", `${newKey}:/new-key:ro`],
      ...["-e", "COGNIA_MEMBER_VOLUMES_NEW_MASTER_KEY_FILE=/new-key", "member-volumes", "rekey"]
    )
  const tooEarly = await rekey().then(
    () => "ran",
    (error) => error.stderr
  )
  check("keys are not resealed under a running service", /in use/.test(tooEarly), tooEarly)
  await compose("stop", "member-volumes")
  await rekey()
  writeFileSync(oldKey, readFileSync(newKey))
  await compose("up", "-d", "--wait", "member-volumes")
  const resealed = await volume("open", b)
  check("a volume opens under the rotated key", resealed?.volume?.state === "open", resealed)
  await volume("close", b)
}

const connect = (host, port) =>
  `timeout 3 bash -c 'exec 3<>/dev/tcp/${host}/${port}' 2>/dev/null && echo open || echo closed`
const viaProxy = (gateway, target) =>
  `exec 3<>/dev/tcp/${gateway}/3128; printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' >&3; timeout 15 head -n1 <&3`

async function checkGateway() {
  const container = `${project}-desktop-gateway-1`
  const nets = [1, 2].map((n) => ({ name: `${run}-net${n}`, at: `10.213.${n}` }))
  const listen = `use IO::Socket::INET; $l=IO::Socket::INET->new(LocalPort=>8000,Listen=>5,ReuseAddr=>1); while($c=$l->accept){$q=<$c>; print $c "screen $q"; close $c}`
  for (const [index, net] of nets.entries()) {
    await docker([
      ...["network", "create", "--internal", "--subnet", `${net.at}.0/24`],
      ...["-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated", net.name],
    ])
    await docker(["network", "connect", "--ip", `${net.at}.2`, net.name, container])
    const attach = ["--network", net.name, "--ip", `${net.at}.3`]
    await desktop(`desk${index + 1}`, attach, ["perl", "-e", listen])
  }
  const [first, second] = nets

  // Something that listens on every address of the Host.
  await docker([
    ...["run", "-d", "--name", `${run}-host`, "--network", "host", tool, "perl", "-e"],
    listen.replace("8000", "18431"),
  ])
  const hostAddresses = (await onHost("hostname -I")).split(/\s+/).filter((ip) => ip.includes("."))
  // The allowed domain's own address: it has to be one the Host can reach.
  const outside = (await onHost(`getent ahostsv4 ${options["allowed-domain"]}`)).split(/\s/)[0]
  const targets = [
    ...hostAddresses.map((ip) => [`the Host at ${ip}`, ip, 18431]),
    ["the internet", outside, 443],
    ["metadata", "169.254.169.254", 80],
    ["another desktop", `${second.at}.3`, 8000],
    ["another desktop's gateway", `${second.at}.2`, 3128],
  ]
  const reach = await Promise.all(
    targets.map(async ([name, host, port]) => {
      const local = /^the (Host|internet)/.test(name)
      const [guest, control] = await Promise.all([
        inside("desk1", connect(host, port)),
        local ? onHost(connect(host, port)) : "open",
      ])
      return { name, guest, control }
    })
  )
  for (const { name, guest, control } of reach) {
    check(`a desktop cannot reach ${name}`, guest === "closed" && control === "open", {
      guest,
      control,
    })
  }
  const lookup = await inside(
    "desk1",
    `timeout 8 getent hosts ${options["allowed-domain"]} || echo none`
  )
  check("a desktop resolves no outside name", lookup === "none", lookup)
  const own = await inside("desk1", connect(`${first.at}.2`, 3128))
  check("a desktop reaches its gateway", own === "open", own)

  const domain = options["allowed-domain"]
  const through = (target) => inside("desk1", viaProxy(`${first.at}.2`, target))
  const none = await through(`${domain}:443`)
  check("no domain is allowed at first", / 403 /.test(none), none)
  const set = await ask("gateway", {
    op: "set_domains",
    revision: 1,
    domains: [domain, "private.smoke.test", "metadata.smoke.test"],
  })
  check("the domains are accepted", set?.revision === 1, set)
  const answers = await Promise.all(
    [
      [`${domain}:443`, / 200 /],
      [`${domain}:22`, / 403 /],
      ["1.1.1.1:443", / 403 /],
      ["private.smoke.test:443", / 403 /],
      ["metadata.smoke.test:443", / 403 /],
      [`${second.at}.3:443`, / 403 /],
    ].map(async ([target, expected]) => ({ target, expected, answer: await through(target) }))
  )
  for (const { target, expected, answer } of answers) {
    check(`the proxy answers ${target} with${expected.source}`, expected.test(answer), answer)
  }

  // A tunnel that is open when its domain is withdrawn.
  const held = inside(
    "desk1",
    `exec 3<>/dev/tcp/${first.at}.2/3128; printf 'CONNECT ${domain}:443 HTTP/1.1\\r\\n\\r\\n' >&3; ` +
      `read -r line <&3; read -r line <&3; touch /tmp/held; timeout 30 cat <&3 >/dev/null; echo ended $?`
  )
  await inside("desk1", "for i in $(seq 100); do [ -e /tmp/held ] && break; sleep 0.1; done")
  await ask("gateway", { op: "set_domains", revision: 2, domains: [] })
  const cut = await held
  check("withdrawing a domain cuts its tunnel", cut.endsWith("ended 0"), cut)

  const { decisions = [] } = (await ask("gateway", { op: "decisions", after: 0, limit: 50 })) ?? {}
  const said = (host, outcome) =>
    decisions.some((d) => d.host === host && d.outcome === outcome && d.desktop === `${first.at}.3`)
  check(
    "what was decided is on record",
    said(domain, "allowed") &&
      said("private.smoke.test", "private_address") &&
      said("metadata.smoke.test", "private_address") &&
      said("1.1.1.1", "not_allowed"),
    decisions
  )

  const view = (address, more) => ask("gateway", { op: "view", address, port: 8000 }, more)
  const screen = await view(`${second.at}.3`, { tail: "hello\n" })
  check("the Host reaches a desktop's screen", screen?.ok && screen.tail === "screen hello", screen)
  const stranger = await view(`${second.at}.3`, { uid: "4321" })
  check("another uid does not", stranger === null, stranger)
  const elsewhere = await view("172.17.0.1")
  check(
    "nor does it reach anything else",
    elsewhere?.error === "desktop_address_refused",
    elsewhere
  )

  const router = await docker(
    [
      ...["run", "--rm", "-e", "COGNIA_DESKTOP_SUBNET=10.213.0.0/16"],
      ...["-e", "COGNIA_DESKTOP_GATEWAY_ALLOWED_UIDS=1", options["gateway-image"]],
    ],
    { fails: true }
  )
  check("a gateway that forwards packets does not start", /forwards packets/.test(router), router)
}

async function cleanup() {
  const quiet = (promise) => promise.catch((error) => console.error(`cleanup: ${error.message}`))
  const names = await docker(["ps", "-aq", "--filter", `name=${run}-`])
  const extras = names.split("\n").filter(Boolean)
  // A failed run may leave a volume open: close it before its service goes.
  const listed = await ask("volumes", { op: "list" }).catch(() => null)
  const services = new Set(
    (await compose("ps", "-aq").catch(() => ({ stdout: "" }))).stdout
      .split("\n")
      .map((id) => id.slice(0, 12))
  )
  const guests = extras.filter((id) => !services.has(id))
  if (guests.length) await quiet(docker(["rm", "-f", ...guests]))
  for (const { volume: id, state } of listed?.volumes ?? []) {
    if (state === "open") await quiet(volume("close", id))
  }
  await quiet(compose("down", "-v", "--timeout", "2"))
  for (const n of [1, 2]) await docker(["network", "rm", `${run}-net${n}`]).catch(() => {})
  await quiet(docker(["run", "--rm", "-v", "/var/tmp:/t", tool, "rm", "-rf", `/t/${run}`]))
  rmSync(scratch, { recursive: true, force: true })
}

mkdirSync(scratch, { recursive: true })
writeFileSync(composeEnv.COGNIA_MEMBER_VOLUMES_MASTER_KEY_FILE, randomBytes(32).toString("hex"))
writeFileSync(
  overrideFile,
  `services:
  desktop-gateway:
    extra_hosts: ["private.smoke.test:10.0.0.5", "metadata.smoke.test:169.254.169.254"]
`
)
try {
  await compose("up", "-d", "--no-build", "--pull", "missing", "--wait")
  await checkVolumes()
  await checkGateway()
} catch (error) {
  failures.push(error.message)
  console.error(error.stderr || error)
  console.error((await compose("logs", "--tail", "40").catch(() => ({}))).stdout)
} finally {
  await cleanup()
}
console.log(failures.length ? `\n${failures.length} failed` : "\nall passed")
process.exit(failures.length ? 1 : 0)
