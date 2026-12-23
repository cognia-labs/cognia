#!/usr/bin/env node
/**
 * Smoke for the services beside member desktops (ADR-0276): the encrypted
 * volumes, the desktop gateway and the desktop Docker proxy, started from the
 * shipped compose overlay on a real Docker daemon, with guests under gVisor.
 *
 * It answers what unit tests cannot: whether a closed volume shows plaintext,
 * whether a full one takes space from the Host, and what a guest can reach.
 * The Host's addresses and the internet are also tried from the Host, so a
 * closed port is not mistaken for isolation; the other desktop is reached
 * through the gateway later.
 *
 * With `--record` a run on which everything passed also writes down what it ran
 * against. That record qualifies the Host for desktops for as long as
 * `deploy/compose/member-desktop-proof.mjs` finds nothing changed.
 *
 *   node scripts/smoke/member-desktop-services.mjs \
 *     --volumes-image <image> --gateway-image <image> \
 *     --docker-proxy-image <image> --desktop-image <repository@sha256:…> \
 *     --engine <linux binary of cognia-member-desktop's example `lifecycle`> \
 *     [--runtime runsc] [--tool-image debian:bookworm-slim] \
 *     [--allowed-domain example.com] [--together 2] [--record <file>]
 *
 * The daemon needs the runtime, dm-crypt and Docker 28 or newer. Everything the
 * smoke makes carries a random instance name and is removed at the end.
 */

import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"

import { facts } from "../../deploy/compose/member-desktop-proof.mjs"

const exec = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const SERVER_UID = "10001"
const MIB = 1024 * 1024

const { values: options } = parseArgs({
  options: {
    "volumes-image": { type: "string" },
    "gateway-image": { type: "string" },
    "docker-proxy-image": { type: "string" },
    "desktop-image": { type: "string" },
    engine: { type: "string" },
    runtime: { type: "string", default: "runsc" },
    "tool-image": { type: "string", default: "debian:bookworm-slim" },
    "allowed-domain": { type: "string", default: "example.com" },
    // How many desktops have to run at once.
    together: { type: "string", default: "2" },
    // Where to write what passed and against what, for the proof command.
    record: { type: "string" },
  },
})
const required = ["volumes-image", "gateway-image", "docker-proxy-image", "desktop-image", "engine"]
for (const name of required) {
  if (options[name]) continue
  console.error(`--${name} is required`)
  process.exit(2)
}

const run = `md-smoke-${randomBytes(4).toString("hex")}`
// As in a deployment: the Docker proxy finds the gateway by this project name.
const project = run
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
  COGNIA_DOCKER_PROXY_IMAGE: options["docker-proxy-image"],
  COGNIA_DESKTOP_IMAGE: options["desktop-image"],
  COGNIA_DESKTOP_MEMORY_MIB: "1200",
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

const passed = []
const failures = []
function check(name, holds, detail) {
  console.log(`${holds ? "ok  " : "FAIL"} ${name}${holds ? "" : `: ${JSON.stringify(detail)}`}`)
  ;(holds ? passed : failures).push(name)
}

// Perl's core has Unix sockets, and Debian's base image has perl.
const ASK = `use IO::Socket::UNIX; $s=IO::Socket::UNIX->new(Peer=>$ARGV[0]) or die "connect: $!";
local $/; print $s <STDIN>; $s->flush; print <$s>;`

function send(service, input, uid = SERVER_UID) {
  const [volume, socket] = {
    volumes: [`${run}_member_volumes_socket`, "service.sock"],
    gateway: [`${run}_desktop_gateway_socket`, "control.sock"],
    docker: [`${run}_desktop_docker_socket`, "docker.sock"],
  }[service]
  const args = ["run", "--rm", "-i", "--network", "none", "--user", uid, "-v", `${volume}:/s`]
  return docker([...args, tool, "perl", "-e", ASK, `/s/${socket}`], { input })
}

async function ask(service, request, { uid, tail = "" } = {}) {
  const output = await send(service, `${JSON.stringify(request)}\n${tail}`, uid)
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
    "cat /dev/zero 2>&1 > /home/desk/fill; stat -c %s /home/desk/fill"
  )
  const after = await free()
  check("a full volume reports it is full", /No space left/i.test(filled), filled)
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

/** An HTTP request to the desktop Docker proxy, as `cognia-server` sends it. */
async function engine(method, path, body) {
  const text = body === undefined ? "" : JSON.stringify(body)
  // HTTP/1.0: the answer ends with the connection and is never chunked.
  const head = `${method} ${path} HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n`
  const answer = await send("docker", head + text)
  const [, status] = answer.match(/^HTTP\/1\.\d (\d+)/) ?? []
  // `send` trims, so an answer without a body has no blank line left.
  const [, payload] = answer.match(/\r\n\r\n([^]*)$/) ?? []
  return { status: Number(status), body: payload ? JSON.parse(payload) : null }
}

/** What `cognia_host_service::member_desktop` builds, written out once more. */
function desktopBodies(id, token) {
  const name = `cognia-${run}-desktop-${id}`
  const labels = {
    "cognia.owner": "cognia-member-desktop",
    "cognia.deployment": run,
    "cognia.desktop": id,
  }
  const at = "10.213.9"
  const proxy = `http://${at}.2:3128`
  const memory = 1200 * MIB
  const network = {
    Name: name,
    Driver: "bridge",
    Internal: true,
    Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
    EnableIPv6: false,
    IPAM: { Driver: "default", Config: [{ Subnet: `${at}.0/29` }] },
    Labels: labels,
  }
  const container = {
    Image: options["desktop-image"],
    Hostname: "desktop",
    Labels: labels,
    Env: [
      `COGNIA_CUA_AUTH_TOKEN=${token}`,
      `https_proxy=${proxy}`,
      `HTTPS_PROXY=${proxy}`,
      "no_proxy=localhost,127.0.0.1",
    ],
    HostConfig: {
      Runtime: "runsc",
      NetworkMode: name,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      CapAdd: ["SETUID", "SETGID", "CHOWN", "DAC_OVERRIDE", "FOWNER"],
      SecurityOpt: ["no-new-privileges:true"],
      NanoCpus: 2_000_000_000,
      Memory: memory,
      MemorySwap: memory,
      PidsLimit: 512,
      Tmpfs: {
        "/tmp": "size=512m,mode=1777",
        "/run": "size=64m,mode=755",
        "/var/log": "size=16m,mode=755",
      },
      Mounts: [
        {
          Type: "bind",
          Source: `${hostDir}/mounts/${id}`,
          Target: "/home/cua",
          BindOptions: { Propagation: "rprivate", CreateMountpoint: false },
        },
      ],
      RestartPolicy: { Name: "no" },
      LogConfig: { Type: "none" },
    },
    NetworkingConfig: {
      EndpointsConfig: { [name]: { IPAMConfig: { IPv4Address: `${at}.3` } } },
    },
  }
  return { name, address: `${at}.3`, gateway: `${at}.2`, network, container }
}

/** A real desktop, made the way the Host will make it. */
async function checkDesktop() {
  const id = randomBytes(16).toString("hex")
  const token = randomBytes(32).toString("hex")
  const { name, address, gateway, network, container } = desktopBodies(id, token)
  const at = `/containers/${name}`
  const made = await engine("POST", "/networks/create", network)
  check("the proxy admits a desktop's network", made.status === 201, made)
  const joined = await engine("POST", `/networks/${name}/connect`, {
    Container: `${project}-desktop-gateway-1`,
    EndpointConfig: { IPAMConfig: { IPv4Address: gateway } },
  })
  check("and the gateway on it", joined.status === 200, joined)
  const intruder = await engine("POST", `/networks/${name}/connect`, {
    Container: `${project}-desktop-docker-proxy-1`,
    EndpointConfig: { IPAMConfig: { IPv4Address: gateway } },
  })
  check("and nobody else", intruder.status === 403, intruder)

  await volume("create", id)
  const create = (body = container) => engine("POST", `/containers/create?name=${name}`, body)
  const start = () => engine("POST", `${at}/start`)
  const closed = await create()
  const unstarted = closed.status === 201 ? await start() : closed
  check("a desktop does not start while its disk is closed", unstarted.status >= 400, unstarted)
  if (closed.status === 201) await engine("DELETE", `${at}?force=1`)

  await volume("open", id)
  const wider = structuredClone(container)
  wider.HostConfig.Privileged = false
  const refused = await create(wider)
  check("one field more is refused, even a harmless one", refused.status === 403, refused)
  const created = await create()
  check("the exact shape is created", created.status === 201, created)
  const twin = await create()
  check("a second desktop on the same disk is not", twin.status === 409, twin)
  const started = await start()
  check("it starts", started.status === 204, started)

  const health = async () => {
    const tail = `GET /cognia/health HTTP/1.0\r\nHost: ${address}\r\nX-Cognia-Sandbox-Token: ${token}\r\n\r\n`
    const seen = await ask("gateway", { op: "view", address, port: 8000 }, { tail }).catch(
      () => null
    )
    return / 200 /.test(seen?.tail.split("\n")[0] ?? "")
  }
  let ready = false
  for (let n = 0; n < 30 && !ready; n++) {
    ready = await health()
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 500))
  }
  check(
    "its server answers the Host through the gateway",
    ready,
    await docker(["inspect", "-f", "{{json .State}}", name])
  )

  const look = (script, user = "cua") =>
    docker(["exec", "-u", user, name, "sh", "-c", script]).catch((error) => String(error.stderr))
  const [kernel, home, root, programs] = await Promise.all([
    // Older gVisor names itself only in dmesg, which newer gVisor keeps for root.
    look("cat /proc/version; dmesg 2>/dev/null | head -n 3"),
    look("echo kept > ~/kept && cat ~/kept"),
    look("touch /etc/x 2>&1; touch /opt/x 2>&1; true", "root"),
    look("ps ax -o args | grep -c '[c]hromium' ; ps ax -o args | grep -c '[X]vfb'"),
  ])
  check("it runs on gVisor's kernel", /gvisor/i.test(kernel), kernel)
  check("its home is writable", home === "kept", home)
  check("the rest of it is not, even for root", (root.match(/Read-only/g) ?? []).length === 2, root)
  check("the browser and the screen are running", /^[1-9]\d*\n[1-9]/.test(programs), programs)

  await ask("gateway", { op: "set_domains", revision: 10, domains: [options["allowed-domain"]] })
  const fetchInside = (url) =>
    look(
      `python3 -c "import urllib.request as u; print(u.urlopen('${url}', timeout=15).status)" 2>&1 | tail -n 1`
    )
  const [allowed, outside] = await Promise.all([
    fetchInside(`https://${options["allowed-domain"]}/`),
    fetchInside("https://not-allowed.example.org/"),
  ])
  // An HTTPError is the site's own answer; the gateway's refusal is a failed tunnel.
  check("a program inside reaches the allowed domain", /^200$|HTTPError/.test(allowed), allowed)
  check("and is refused another", /Tunnel connection failed: 403/.test(outside), outside)

  const paused = await engine("POST", `${at}/pause`)
  const state = await engine("GET", `${at}/json`)
  check("it pauses", paused.status === 204 && state.body?.State?.Paused === true, state.body?.State)
  const resumed = await engine("POST", `${at}/unpause`)
  check("and resumes", resumed.status === 204 && (await health()), resumed)

  const peeks = await Promise.all([
    engine("POST", `${at}/exec`, { Cmd: ["id"] }),
    engine("GET", `${at}/logs?stdout=1`),
    engine("POST", `/containers/${project}-desktop-gateway-1/stop`),
  ])
  check(
    "the proxy opens no way inside, nor to another container",
    peeks.every((p) => p.status === 403),
    peeks
  )

  const busy = await volume("close", id)
  check("its disk does not close under it", busy?.error === "volume_busy", busy)
  const removed = await engine("DELETE", `${at}?force=1`)
  const shut = await volume("close", id)
  check(
    "it is removed and the disk closes",
    removed.status === 204 && shut?.volume?.state === "closed",
    { removed, shut }
  )
  await engine("POST", `/networks/${name}/disconnect`, {
    Container: `${project}-desktop-gateway-1`,
    Force: true,
  })
  const gone = await engine("DELETE", `/networks/${name}`)
  check("its network is removed", gone.status === 204, gone)
}

/** The Host's own engine, over the three sockets, as `cognia-server`'s user. */
async function checkEngine() {
  copyFileSync(options.engine, join(scratch, "lifecycle"))
  const sockets = {
    COGNIA_MEMBER_VOLUMES_SOCKET: [`${run}_member_volumes_socket`, "service.sock"],
    COGNIA_DESKTOP_GATEWAY_SOCKET: [`${run}_desktop_gateway_socket`, "control.sock"],
    COGNIA_DESKTOP_DOCKER_SOCKET: [`${run}_desktop_docker_socket`, "docker.sock"],
  }
  const mounts = Object.entries(sockets).flatMap(([name, [volume, socket]]) => [
    ...["-v", `${volume}:/run/${volume}`, "-e", `${name}=/run/${volume}/${socket}`],
  ])
  const settings = {
    STATE_DIR: "/state",
    COGNIA_DEPLOYMENT_ID: run,
    COGNIA_DESKTOP_IMAGE: options["desktop-image"],
    COGNIA_DESKTOP_SUBNET: "10.213.0.0/16",
    COGNIA_DESKTOP_MEMORY_MIB: composeEnv.COGNIA_DESKTOP_MEMORY_MIB,
    COGNIA_MEMBER_VOLUMES_DIR: hostDir,
  }
  const runEngine = async (more = {}) => {
    const output = await docker([
      ...["run", "--rm", "--network", "none", "--user", SERVER_UID],
      ...["--tmpfs", "/state:mode=1777", ...mounts],
      ...Object.entries({ ...settings, ...more }).flatMap(([name, value]) => [
        "-e",
        `${name}=${value}`,
      ]),
      ...["-v", `${join(scratch, "lifecycle")}:/lifecycle:ro`, tool, "/lifecycle"],
    ])
    return output.split("\n").map((line) => JSON.parse(line))
  }
  const steps = await runEngine()
  const digest = options["desktop-image"].split("@")[1]
  const receipts = steps.filter(({ step }) => step === "released").map(({ receipt }) => receipt)
  const every = (step, holds) =>
    steps.filter((s) => s.step === step).length === 2 &&
    steps.every((s) => s.step !== step || holds(s))
  check(
    "the engine makes a desktop",
    every("provisioned", (s) => s.image === digest),
    steps
  )
  check(
    "a restarted Host finds the same one",
    every("repeated", (s) => s.same),
    steps
  )
  check(
    "it connects to its server",
    every("connected", (s) => / 200 /.test(s.answer)),
    steps
  )
  check(
    "it sees it frozen",
    every("frozen", (s) => s.seen === "Frozen"),
    steps
  )
  check(
    "it lets it go on, and its server still answers",
    every("resumed", (s) => s.seen === "Running" && s.answered),
    steps
  )
  check(
    "it accounts for what was used",
    receipts.every(
      (r) => r.endedAtMs > r.startedAtMs && r.pausedMs > 0 && r.diskMib === 64 && r.cpuMillis > 0
    ),
    receipts
  )
  check(
    "one disk is kept, then destroyed when it is not to be kept",
    receipts.map((r) => r.disk).join() === "closed,destroyed",
    receipts
  )
  const count = Number(options.together)
  const group = await runEngine({ TOGETHER: options.together })
  const of = (step) => group.filter((s) => s.step === step)
  check(
    `${count} desktops run at once, each on a network of its own`,
    new Set(of("up").map((s) => s.address)).size === count,
    group
  )
  check(
    "freezing one leaves the others running",
    of("beside").length === count - 1 && of("beside").every((s) => / 200 /.test(s.answer)),
    group
  )
  check(
    "and each is accounted for",
    of("gone").length === count && of("gone").every((s) => s.receipt.disk === "destroyed"),
    group
  )
  const left = await Promise.all([
    docker(["ps", "-aq", "--filter", `name=cognia-${run}-desktop-`]),
    docker(["network", "ls", "-q", "--filter", `name=cognia-${run}-desktop-`]),
  ])
  const { volumes } = await ask("volumes", { op: "list" })
  check(
    "it leaves no container, no network and no open disk",
    left.join("") === "" && volumes.every((v) => v.state !== "open"),
    { left, volumes }
  )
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
  const networks = await docker(["network", "ls", "-q", "--filter", `name=${run}`])
  for (const id of networks.split("\n").filter(Boolean)) await quiet(docker(["network", "rm", id]))
  await quiet(docker(["run", "--rm", "-v", "/var/tmp:/t", tool, "rm", "-rf", `/t/${run}`]))
  rmSync(scratch, { recursive: true, force: true })
}

mkdirSync(scratch, { recursive: true })
writeFileSync(composeEnv.COGNIA_MEMBER_VOLUMES_MASTER_KEY_FILE, randomBytes(32).toString("hex"))
writeFileSync(
  overrideFile,
  `services:
  # The overlay adds to the Host's own service, which this does not start.
  cognia-server:
    image: ${tool}
    profiles: [host]
  desktop-gateway:
    extra_hosts: ["private.smoke.test:10.0.0.5", "metadata.smoke.test:169.254.169.254"]
`
)
try {
  await compose("up", "-d", "--no-build", "--pull", "missing", "--wait")
  await checkVolumes()
  await checkGateway()
  await checkDesktop()
  await checkEngine()
  if (options.record && !failures.length) {
    const about = {
      project,
      desktopImage: options["desktop-image"],
      tool,
      runtime: options.runtime,
    }
    const record = {
      version: 1,
      passed: true,
      qualifiedAt: new Date().toISOString(),
      desktopReference: options["desktop-image"],
      runtime: options.runtime,
      tool,
      together: Number(options.together),
      checks: passed,
      facts: await facts((...args) => docker(args), about),
    }
    writeFileSync(options.record, `${JSON.stringify(record, null, 2)}\n`)
  }
} catch (error) {
  failures.push(error.message)
  console.error(error.stderr || error)
  console.error((await compose("logs", "--tail", "40").catch(() => ({}))).stdout)
} finally {
  await cleanup()
}
console.log(failures.length ? `\n${failures.length} failed` : "\nall passed")
process.exit(failures.length ? 1 : 0)
