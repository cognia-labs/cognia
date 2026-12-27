import type { PersistentProcessRecord } from "./client"

/** A running instance, for tests. */
export function processRecord(
  change: Partial<PersistentProcessRecord> = {}
): PersistentProcessRecord {
  return {
    instanceId: "i1",
    accountId: "acc",
    ownerId: "demo",
    declarationId: "api",
    scope: "workspace",
    root: "/work",
    key: "",
    label: "API",
    command: "/usr/bin/serve --port=41001",
    cwd: "/work",
    declarationDigest: "d1",
    optionsDigest: "o1",
    state: "ready",
    ports: { http: 41001 },
    rules: { exposure: "loopback", startTimeoutMs: 60_000, stdin: "closed" },
    jobId: "job-1",
    pid: 77,
    startedAt: 1_000,
    readyAt: 2_000,
    outputOffset: 0,
    revision: 1,
    ...change,
  }
}
