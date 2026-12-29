// Run as the Linux infrastructure operator on the Docker host. Pre-provision
// the reserved volume subdirectory .cognia-probe with its own byte AND inode
// cap (<=32 MiB, <=4096 inodes) and owner 10001. It must contain no user data.
// Run separately for personalExecution and workspaceExecution every 2 minutes.
// node probe-organization.mjs <path> <deployment-id> <generation> <baseline.json> <proof-directory> [image] [bundle-digest]
// It proves one image with one agent bundle: the baseline's default entry with
// the current bundle, or the ones named. An image is a baseline entry's id or a
// pinned reference (registry/repository@sha256:...). Every probe of a path fills
// the same .cognia-probe area, so run them one after the other.
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const guest = `set -eu
test "$(id -u):$(id -g)" = 10001:10001
test "$(id -G)" = 10001
awk '/^Cap(Eff|Prm|Inh|Amb):/ {if ($2 !~ /^0+$/) exit 1; c++}
 /^NoNewPrivs:/ {n=$2}
 /^Seccomp:/ {s=$2}
 END {if (c != 4 || n != 1 || s != 2) exit 1}' /proc/self/status
awk '$5 == "/" && $6 ~ /^ro(,|$)/ {root=1}
 $5 == "/cognia" && $6 ~ /^ro(,|$)/ {bundle=1}
 $5 == "/workspace" && $6 ~ /^rw(,|$)/ {workspace=1}
 END {exit !(root && bundle && workspace)}' /proc/self/mountinfo
test "$(ls /sys/class/net)" = lo
/cognia/bin/cognia-sandboxd probe --user 10001 --out - >/tmp/report
cd /workspace
test "$(stat -f -c %c .)" -le 4096
test "$(( $(stat -f -c %S .) * $(stat -f -c %b .) ))" -le 33554432
d=$(mktemp -d ./bounded.XXXXXXXX)
trap 'rm -rf -- "$d"' EXIT
echo ok > "$d/test"
if dd if=/dev/zero of="$d/full" bs=65536 count=514 conv=fsync 2>/tmp/error; then exit 1; fi
grep -Eq 'No space left on device|Disk quota exceeded' /tmp/error
rm "$d/full"
i=0
while touch "$d/i$i" 2>/tmp/error; do
  i=$((i+1))
  test "$i" -le 4096
done
test "$i" -gt 0
grep -Eq 'No space left on device|Disk quota exceeded' /tmp/error
cat /tmp/report`

function pinned(image) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image?.digest)) throw new Error("pinned image required")
  const name = image.registry + "/" + image.repository
  if (!/^[a-z0-9][a-z0-9./:_-]+$/.test(name)) throw new Error("invalid image reference")
  return name + "@" + image.digest
}

function chosenImage(baseline, image) {
  const pin = /^([^/@]+)\/([^@]+)@(sha256:[a-f0-9]{64})$/.exec(image)
  if (pin) return { registry: pin[1], repository: pin[2], digest: pin[3] }
  const entry = baseline.entries.find((e) => e.id === image)
  if (!entry || entry.revokedAt != null) throw new Error("no such image in the baseline")
  return entry.image
}

function chosenBundle({ bundle }, digest) {
  const offered = [bundle?.current, ...(bundle?.retained ?? [])].find((b) => b?.digest === digest)
  if (!offered) throw new Error("no such bundle in the baseline")
  return offered
}

export function configure(path, deployment, generation, baseline, image, bundle) {
  if (!["personalExecution", "workspaceExecution"].includes(path)) throw new Error("invalid path")
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(deployment)) throw new Error("invalid deployment")
  if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error("invalid generation")
  const entry = baseline.entries.find((e) => e.id === baseline.defaultEntryId)
  if (!baseline.multiTenant || !baseline.sandboxPool?.enabled || !entry || entry.revokedAt != null)
    throw new Error("organization baseline required")
  const wanted = {
    image: pinned(image ? chosenImage(baseline, image) : entry.image),
    bundle: pinned(bundle ? chosenBundle(baseline, bundle) : baseline.bundle?.current),
  }
  const usual =
    wanted.image === pinned(entry.image) && wanted.bundle === pinned(baseline.bundle.current)
  const short = (reference) => reference.split("@sha256:")[1].slice(0, 12)
  return {
    // The Host reads every <path>.json and <path>.<any name>.json.
    file: usual ? path + ".json" : `${path}.${short(wanted.image)}-${short(wanted.bundle)}.json`,
    path,
    hostId: deployment,
    deploymentGeneration: generation,
    provider: "docker",
    policyDigest: "rev-" + baseline.revision,
    volume: deployment + (path === "personalExecution" ? "_private_volumes" : "_workspace_roots"),
    ...wanted,
  }
}

export function receipt(config, report, kernelVersion, provedAtMs) {
  const { user } = report
  if (
    user?.uid !== 10001 ||
    user.gid !== 10001 ||
    !Array.isArray(user.groups) ||
    user.groups.some((group) => group !== 10001) ||
    !report.workspaceWritable ||
    report.problems?.length ||
    !report.libc
  )
    throw new Error("incomplete guest evidence")
  const { file: _file, image, bundle, volume: _volume, ...identity } = config
  return {
    ...identity,
    kernelVersion,
    provedAtMs,
    expiresAtMs: provedAtMs + 240000,
    imageDigest: image.split("@")[1],
    templateDigest: bundle.split("@")[1],
    localRunscMountVerified: true,
    storageHardQuotaEnforced: true,
    networkOffVerified: true,
    providerFreezeAndReceiptVerified: false,
    perRecipientStreamRevokeVerified: false,
  }
}

function execute([path, deployment, generation, baseline, directory, image, bundle]) {
  if (process.platform !== "linux" || process.getuid() !== 0)
    throw new Error("Linux operator required")
  const config = configure(
    path,
    deployment,
    Number(generation),
    JSON.parse(readFileSync(baseline, "utf8")),
    image,
    bundle
  )
  const root = realpathSync(directory)
  const info = statSync(root)
  if (!info.isDirectory() || info.uid || info.mode & 0o022)
    throw new Error("untrusted proof directory")
  const destination = join(root, config.file)
  const id = "cognia-probe-" + randomUUID()
  const temporary = join(root, id)
  const docker = (...args) =>
    execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
      timeout: 60000,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    })
  const run = [
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--log-driver=none",
    "--memory=512m",
    "--cpus=1",
    "--pids-limit=64",
    "--tmpfs=/tmp:size=16777216,nr_inodes=2048,mode=1777",
  ]
  const mount = "type=volume,source=" + id + ",target=/cognia"
  try {
    docker("volume", "inspect", config.volume)
    docker("volume", "create", id)
    docker(
      ...run,
      "--name",
      id + "-install",
      "--mount",
      mount,
      config.bundle,
      "install",
      "--stage",
      "core"
    )
    const output = docker(
      ...run,
      "--name",
      id,
      "--runtime=runsc",
      "--user=10001:10001",
      "--mount",
      mount + ",readonly",
      "--mount",
      "type=volume,source=" +
        config.volume +
        ",target=/workspace,volume-subpath=.cognia-probe,volume-nocopy",
      "--entrypoint=/bin/sh",
      config.image,
      "-c",
      guest
    )
    const result = receipt(
      config,
      JSON.parse(output),
      readFileSync("/proc/sys/kernel/osrelease", "utf8").trim(),
      Date.now()
    )
    writeFileSync(temporary, JSON.stringify(result), { flag: "wx", mode: 0o644 })
    renameSync(temporary, destination)
  } catch (error) {
    rmSync(destination, { force: true })
    for (const container of [id, id + "-install"]) {
      try {
        docker("rm", "-f", container)
      } catch {
        /* The --rm container is already gone. */
      }
    }
    throw error
  } finally {
    rmSync(temporary, { force: true })
    docker("volume", "rm", id)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  execute(process.argv.slice(2))
