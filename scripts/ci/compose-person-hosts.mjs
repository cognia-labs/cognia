import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { invitationFromPairJson } from "./compose-pair.mjs"

const script = fileURLToPath(import.meta.url)
const compose = fileURLToPath(new URL("../../deploy/compose/", import.meta.url))
const profile = fileURLToPath(
  new URL("../../tests/real-e2e/persons-provider-profiles.json", import.meta.url)
)
const roles = {
  member: ["org_e2e-member", "cognia-server-oidc-member", "https://member.cognia.localhost:27892"],
  owner: ["org_e2e-owner", "cognia-server-oidc-owner", "https://owner.cognia.localhost:27893"],
  cloud: ["org_smoke-persons", "cognia-server-cloud", "https://127.0.0.1:27894"],
}
const verbs = [
  "device_person.bind",
  "org_people.read",
  "partition.bind",
  "standing.read",
  "standing.stream",
  "workspace_access.read",
]
const hash = (value) => createHash("sha256").update(value).digest("hex")
const credentialKey = (role) =>
  `COGNIA_${role === "cloud" ? "CLOUD" : "OIDC_" + role.toUpperCase()}_COLLAB_SERVICE_CREDENTIAL`

export function credentialsFor(project, now = Date.now()) {
  const env = {}
  const grants = Object.entries(roles).map(([role, [orgId]]) => {
    const token = randomBytes(32).toString("hex")
    env[credentialKey(role)] = token
    return {
      credentialSha256: hash(token),
      orgId,
      hostId: project + "-" + role,
      allowedVerbs: role === "cloud" ? [...verbs, "partition.purge"] : verbs,
      expiresAtMs: now + 3 * 60 * 60_000,
      revoked: false,
    }
  })
  return { ...env, COLLAB_MULTI_TENANT_HOST_CREDENTIALS: JSON.stringify(grants) }
}

function directoryFor(root, role) {
  if (!Object.hasOwn(roles, role)) throw new Error("Invalid E2E role")
  if (!/^\/var\/tmp\/cognia-headless-[a-zA-Z0-9]{6}$/.test(root))
    throw new Error("Invalid E2E directory")
  return root + "/" + role
}

export function partitionsFor(root, role) {
  const home = directoryFor(root, role)
  const org = roles[role][0]
  const account = (user) => "pb_" + hash(org + "\0usr_" + user).slice(0, 24)
  const disk = (user, generation = 1) =>
    `${home}/data/persons/${account(user)}/ep${generation}_gen${generation}`
  if (role !== "cloud") return [disk("e2e-" + role)]
  return [
    disk("smoke-ada"),
    disk("smoke-bob"),
    disk("smoke-bob", 2),
    `${home}/private/${hash(org)}/${account("smoke-bob")}_ep1_gen1`,
  ]
}

export function serviceConfig(root, role, service, env = process.env) {
  const home = directoryFor(root, role)
  const [org, , url] = roles[role]
  const config = service.environment
  const grant = JSON.parse(env.COLLAB_MULTI_TENANT_HOST_CREDENTIALS).find((g) => g.orgId === org)
  if (
    !grant ||
    config.COGNIA_DEPLOYMENT_MODE !== "multi-tenant" ||
    config.COGNIA_EXECUTION !== "disabled" ||
    config.COGNIA_COLLAB_ORG_ID !== org ||
    config.COGNIA_DEPLOYMENT_ID !== grant.hostId ||
    config.COGNIA_PUBLIC_URL !== url ||
    hash(config.COGNIA_COLLAB_SERVICE_CREDENTIAL) !== grant.credentialSha256
  )
    throw Error("Invalid isolated Host configuration for " + role)
  for (const [key, value] of Object.entries(config)) {
    if (!/^COGNIA_[A-Z0-9_]+$/.test(key) || typeof value !== "string" || /[\r\n\0']/.test(value))
      throw Error("Invalid Host environment field")
  }
  return {
    ...config,
    HOME: home + "/home",
    NODE_ENV: "production",
    COGNIA_DATA_DIR: home + "/data",
    COGNIA_WORKSPACES_DIR: home + "/data/workspaces",
    COGNIA_WORKSPACE_ROOTS_DIR: home + "/workspaces",
    COGNIA_PRIVATE_VOLUMES_DIR: home + "/private",
    COGNIA_ISOLATION_PROOFS_DIR: home + "/proofs",
    COGNIA_PORT: new URL(url).port,
    COGNIA_BRAIN_ENTRY: "/app/brain/cli.mjs",
    COGNIA_PLUGIN_NODE_PATH: "/usr/local/bin/node",
    COGNIA_SIDECAR_SCRIPT: "/app/brain/sidecar/claude-host.mjs",
    COGNIA_MCP_SIDECAR_PATH: "/app/brain/sidecar/cognia-mcp.mjs",
    COGNIA_VSCODE_EXT_HOST_SCRIPT: "/app/brain/sidecar/vscode-ext-host/dist/host.js",
    COGNIA_PERSON_CGROUP_ROOT: `/sys/fs/cgroup/system.slice/${unit(root, role)}.service/workers`,
  }
}

const unit = (root, role) => `cognia-e2e-${root.slice(-6)}-${role}`

const limit = 120_000
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: compose,
    encoding: "utf8",
    timeout: limit,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  })
  if (result.status !== 0)
    throw Error(
      `${command} ${args[command === "sudo" ? 1 : 0]} failed (${result.error?.code ?? result.status})`
    )
  return result.stdout?.trim()
}
const admin = (...args) => run("sudo", ["-n", ...args])
const write = (path, content) => writeFileSync(path, content, { mode: 0o600, flag: "wx" })
const asHost = (...args) =>
  admin("setpriv", "--reuid=10001", "--regid=10001", "--clear-groups", ...args)
function createHostDirectory(path) {
  admin("install", "-d", "-m", "0700", "-o", "10001", "-g", "10001", path)
}
function provision(root, role, config) {
  const home = directoryFor(root, role)
  const volumes = partitionsFor(root, role).map((path, index) => {
    const image = home + "/partition-" + index + ".img"
    write(image, "")
    run("truncate", ["-s", "160M", image])
    run("mkfs.ext4", ["-q", "-N", "16384", image])
    asHost("mkdir", "-p", path)
    admin("mount", "-o", "loop,nodev,nosuid", image, path)
    const fsid = admin(
      "python3",
      "-c",
      "import os,sys; print(os.statvfs(sys.argv[1]).f_fsid % (1 << 64))",
      path
    )
    admin("chown", "10001:10001", path)
    if (path.startsWith(home + "/private/")) asHost("mkdir", path + "/workspace")
    return { path, fsid }
  })
  // The Host may empty the mounted generation. Provisioning owns the account directories.
  if (role === "cloud") asHost("chmod", "0500", home + "/data/persons")
  const proof = config.COGNIA_ISOLATION_PROOFS_DIR
  admin("install", "-d", "-m", "0755", proof)
  write(home + "/inventory", JSON.stringify({ deploymentId: config.COGNIA_DEPLOYMENT_ID, volumes }))
  admin("install", "-m", "0644", home + "/inventory", proof + "/disks.json")
}

function service(root, role, command) {
  const home = directoryFor(root, role)
  const options = [
    "systemd-run",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    "--uid=10001",
    "--gid=10001",
    "-p",
    "NoNewPrivileges=yes",
    "-p",
    "EnvironmentFile=" + home + "/service.env",
    "-p",
    "BindReadOnlyPaths=" +
      root +
      "/hosts:/etc/hosts " +
      root +
      "/brain:/app/brain " +
      root +
      "/node:/usr/local/bin/node",
    "-p",
    "WorkingDirectory=" + home + "/data",
  ]
  const bin = root + "/cognia-server"
  if (command) {
    return run("sudo", ["-n", ...options, "--wait", "--pipe", bin, ...command], {
      stdio: ["inherit", "pipe", "pipe"],
    })
  }
  const launch = `
    parent=\${COGNIA_PERSON_CGROUP_ROOT%/*}
    mkdir "$COGNIA_PERSON_CGROUP_ROOT"
    for dir in "$parent" "$COGNIA_PERSON_CGROUP_ROOT"; do
      echo '+cpu +memory +pids' >"$dir/cgroup.subtree_control"
    done
    exec "$1" serve --bind-loopback --port "$COGNIA_PORT" --advertise-url "$COGNIA_PUBLIC_URL"
  `
  admin(
    ...options,
    "--unit",
    unit(root, role),
    "--service-type=exec",
    "-p",
    "Delegate=yes",
    "-p",
    "DelegateSubgroup=host",
    "-p",
    "CPUQuota=400%",
    "-p",
    "TasksMax=512",
    "-p",
    "MemoryMax=8G",
    "-p",
    "RuntimeMaxSec=1h",
    "/bin/sh",
    "-ec",
    launch,
    "host",
    bin
  )
  const port = new URL(roles[role][2]).port
  const deadline = Date.now() + 95_000
  while (Date.now() < deadline) {
    if (
      spawnSync("curl", ["-kfsS", "--max-time", "3", "https://127.0.0.1:" + port + "/readyz"], {
        timeout: 4000,
        stdio: "ignore",
      }).status === 0
    )
      return
    if (
      spawnSync("systemctl", ["is-active", "--quiet", unit(root, role)], { timeout: 5000 })
        .status !== 0
    )
      throw Error(role + " Host stopped before becoming ready")
    run("sleep", ["0.5"])
  }
  throw Error(role + " Host readiness timed out")
}

export function seedPlan() {
  return [
    ["member", "e2e-member", "E2E member", true],
    ["owner", "e2e-owner", "E2E owner", false],
    ["cloud", "smoke-ada", "Ada", false],
    ["cloud", "smoke-bob", "Bob", true],
    ["cloud", "smoke-idle", "Idle", true],
  ].map(([role, id, name, member]) => {
    const cloud = role === "cloud"
    return {
      member,
      variables: {
        ORG_ID: roles[role][0],
        ORG_NAME: cloud ? "Smoke Persons" : name,
        LOGTO_ORG_ID: cloud ? "logto-smoke-persons" : "tenant-" + id,
        USER_ID: "usr_" + id,
        USER_NAME: name,
        IDENTITY_ID: "identity-" + id,
        IDENTITY_SUBJECT: cloud ? id : "user:web-headless-" + role,
        WORKSPACE_ID: cloud ? "workspace-smoke-persons" : "workspace-" + id,
        WORKSPACE_NAME: "Main",
      },
    }
  })
}

function seed() {
  for (const { member, variables } of seedPlan()) {
    const options = Object.entries(variables).flatMap(([name, value]) => [
      "-e",
      "COLLAB_BOOTSTRAP_" + name + "=" + value,
    ])
    run("docker", ["compose", "run", "--no-deps", "--rm", "-T", ...options, "collab-bootstrap"])
    if (!member) continue
    const { ORG_ID, WORKSPACE_ID, USER_ID } = variables
    const updates = run("docker", [
      "compose",
      "exec",
      "-T",
      "collab-postgres",
      "psql",
      "-XAtq",
      "-1",
      "-U",
      "cognia_collab",
      "-d",
      "cognia_collab",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `UPDATE org_memberships SET role='member' WHERE org_id='${ORG_ID}' AND user_id='${USER_ID}' AND role='owner' RETURNING role;
       UPDATE workspace_memberships SET role='member' WHERE org_id='${ORG_ID}' AND workspace_id='${WORKSPACE_ID}' AND user_id='${USER_ID}' AND role='maintainer' RETURNING role;`,
    ])
    if (updates !== "member\nmember") throw Error("Failed to seed both memberships for " + USER_ID)
  }
}

function start(root) {
  const { services } = JSON.parse(run("docker", ["compose", "config", "--format", "json"]))
  write(
    root + "/hosts",
    "127.0.0.1 localhost signaling collab-server oidc-fixture oidc-fixture.localhost anthropic-fixture\n::1 localhost\n"
  )
  chmodSync(root + "/hosts", 0o644)
  for (const [role, [, name]] of Object.entries(roles)) {
    const home = directoryFor(root, role)
    const config = serviceConfig(root, role, services[name])
    mkdirSync(home, { mode: 0o711 })
    for (const dir of ["home", "data", "data/workspaces", "workspaces", "private"])
      createHostDirectory(home + "/" + dir)
    write(
      home + "/service.env",
      Object.entries(config)
        .map(([key, value]) => key + "='" + value + "'")
        .join("\n") + "\n"
    )
    // The Host must persist its own ownership record before the first partition is mounted.
    service(root, role)
    admin("systemctl", "stop", unit(root, role))
    provision(root, role, config)
    if (role === "cloud") {
      run("install", ["-m", "0644", profile, home + "/profiles.json"])
      service(root, role, ["profiles", "import", home + "/profiles.json"])
    }
    service(root, role)
    console.log("Ready", name)
  }
}

export function assertStopped(role, state) {
  if (state !== "inactive" && state !== "failed") throw Error(role + " Host has not stopped")
}

export function assertUnmounted(root, targets) {
  if (targets.split("\n").some((target) => target === root || target.startsWith(root + "/"))) {
    throw Error("Refusing to remove a mounted E2E directory")
  }
}

function stop(root) {
  const mounts = () => admin("findmnt", "-rn", "-o", "TARGET")
  for (const role of Object.keys(roles)) {
    const name = unit(root, role)
    const state = () =>
      run("systemctl", ["show", "--value", "--property=ActiveState", name + ".service"])
    if (state() !== "inactive") admin("systemctl", "stop", name)
    assertStopped(role, state())
  }
  const active = new Set(mounts().split("\n"))
  for (const role of Object.keys(roles)) {
    for (const path of partitionsFor(root, role)) {
      if (active.has(path)) admin("umount", "--", path)
    }
  }
  assertUnmounted(root, mounts())
  admin("rm", "--one-file-system", "-rf", "--", root)
}

function main([op, role, ...args]) {
  const {
    COMPOSE_PROJECT_NAME: project,
    GITHUB_ENV: output,
    COGNIA_E2E_HOST_ROOT: root,
  } = process.env
  if (
    process.platform !== "linux" ||
    !/^cognia-e2e-\d+-\d+$/.test(project) ||
    process.getuid() === 0
  )
    throw Error("Expected an isolated Linux runner")
  if (op === "prepare") {
    const directory = mkdtempSync("/var/tmp/cognia-headless-")
    write(directory + "/project", project)
    chmodSync(directory, 0o711)
    appendFileSync(output, "COGNIA_E2E_HOST_ROOT=" + directory + "\n")
    for (const [key, value] of Object.entries(credentialsFor(project))) {
      if (key !== "COLLAB_MULTI_TENANT_HOST_CREDENTIALS") console.log("::add-mask::" + value)
      appendFileSync(output, key + "=" + value + "\n")
    }
    return
  }
  if (op === "stop" && !root) return
  directoryFor(root, "cloud")
  if (
    realpathSync(root) !== root ||
    lstatSync(root).uid !== process.getuid() ||
    readFileSync(root + "/project", "utf8") !== project
  )
    throw Error("Foreign E2E directory")
  if (op === "start") return start(root)
  if (op === "seed") return seed()
  if (op === "stop") return stop(root)
  if (op === "pair" && (role === "member" || role === "owner")) {
    const raw = service(root, role, [
      "pair",
      "--json",
      "--direct",
      "--device-name",
      "web-e2e-oidc-" + role,
      "--tenant-id",
      "tenant-e2e-" + role,
      "--advertise-url",
      roles[role][2],
    ])
    console.log(invitationFromPairJson(raw))
    return
  }
  if (
    op === "exec" &&
    role === "cognia-server" &&
    ["persons", "org-credentials", "org-agents"].includes(args[0])
  ) {
    console.log(service(root, "cloud", args))
    return
  }
  throw Error("Unknown E2E Host operation")
}
if (process.argv[1] && resolve(process.argv[1]) === script) main(process.argv.slice(2))
