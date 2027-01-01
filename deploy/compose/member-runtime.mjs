// Produce one additive Compose file per verified Host partition. Keep the
// credential out of the generated manifest and out of every other runtime.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { resolveMemberRuntimePartition } from "../../services/workspace-runtime/src/member-partition.mjs"

const [destination, orgId, memberId, workspaceId, generation] = process.argv.slice(2)
if (!destination || !/^[1-9][0-9]*$/.test(generation ?? "")) {
  throw new Error("usage: member-runtime.mjs NEW_DIR ORG_ID USER_ID WORKSPACE_ID DATA_GENERATION")
}
const baseDir = "/workspace"
const { partitionKey: key, bearerToken } = resolveMemberRuntimePartition({
  baseDir,
  orgId,
  memberId,
  workspaceId,
  sessionGeneration: Number(generation),
})
const dir = path.resolve(destination)
if (dir.includes("$")) throw new Error("Compose output path cannot contain a dollar sign")
mkdirSync(dir, { mode: 0o700 })
const disk = path.join(dir, "disk")
mkdirSync(disk, { mode: 0o700 })
// The operator installs this identity on a new, bounded member filesystem.
// Never claim a populated disk from the runtime process.
writeFileSync(path.join(dir, "disk-owner"), key + "\n", { mode: 0o400, flag: "wx" })
const credential = path.join(dir, key)
const env = path.join(dir, "runtime.env")
// The directory is operator-only. Bind the single credential inode into the
// non-root Host. Runtime children never mount the file or the secret store.
writeFileSync(credential, bearerToken, { mode: 0o400, flag: "wx" })
chmodSync(credential, 0o444)
writeFileSync(env, "COGNIA_WORKSPACE_RUNTIME_SECRET=" + bearerToken + "\n", {
  mode: 0o600,
  flag: "wx",
})
const overlay = {
  services: {
    "cognia-server": {
      secrets: [{ source: key, target: key }],
      networks: ["default", key],
    },
    ["workspace-runtime-" + key]: {
      profiles: ["remote-browser"],
      image: "${COGNIA_WORKSPACE_RUNTIME_IMAGE:?set the approved member runtime image}",
      user: "10001:10001",
      // Skip the shared-runtime entrypoint, which publishes workspace-wide
      // secrets and needs root.
      entrypoint: ["/usr/bin/tini", "--", "node", "/opt/cognia-runtime/src/main.mjs"],
      depends_on: { "cognia-server": { condition: "service_healthy" } },
      networks: [key],
      env_file: [env],
      environment: {
        COGNIA_DEPLOYMENT_MODE: "multi-tenant",
        COGNIA_WORKSPACE_PARTITIONS_DIR: baseDir,
        COGNIA_PERSON_WORKSPACE_MAX_BYTES: "${COGNIA_PERSON_WORKSPACE_MAX_BYTES-5368709120}",
        COGNIA_WORKSPACE_RUNTIME_MAX_INODES: "${COGNIA_WORKSPACE_RUNTIME_MAX_INODES-131072}",
        COGNIA_COLLAB_ORG_ID: orgId,
        COGNIA_MEMBER_ID: memberId,
        COGNIA_MEMBER_GENERATION: generation,
        COGNIA_WORKSPACE_ID: workspaceId,
      },
      volumes: [
        {
          type: "bind",
          source: disk,
          target: baseDir,
          bind: { create_host_path: false, propagation: "rprivate" },
        },
      ],
      logging: { driver: "local", options: { "max-size": "10m", "max-file": "3" } },
      security_opt: ["no-new-privileges:true"],
      cap_drop: ["ALL"],
      read_only: true,
      tmpfs: [
        "/tmp:mode=1777,size=64m,nr_inodes=4096,nosuid,nodev,noexec",
        "/home/cognia:uid=10001,gid=10001,mode=0700,size=64m,nr_inodes=4096,nosuid,nodev,noexec",
      ],
      pids_limit: 512,
      mem_limit: "2g",
      cpus: 2,
      shm_size: "1gb",
      // Drain, browser close and agent stop take longer than Docker's 10 s.
      stop_grace_period: "30s",
      restart: "unless-stopped",
      healthcheck: {
        test: [
          "CMD",
          "node",
          "-e",
          `fetch('http://127.0.0.1:27910/v1/health', {headers:{Authorization:'Bearer '+process.env.COGNIA_WORKSPACE_RUNTIME_SECRET,'x-cognia-partition-key':'${key}'}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`,
        ],
        interval: "10s",
        timeout: "3s",
        retries: 10,
        start_period: "20s",
      },
    },
  },
  secrets: { [key]: { file: credential } },
  networks: { [key]: {} },
}
const file = path.join(dir, "member.compose.json")
writeFileSync(file, JSON.stringify(overlay, null, 2), { mode: 0o600, flag: "wx" })
console.log(file)
