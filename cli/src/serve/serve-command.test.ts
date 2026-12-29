/**
 * `cognia-agent serve` end-to-end against an in-process scripted server
 * (ADR-0059 T-B3): boot → hello/hello_ack → runtimes up → a sync-pull frame
 * answered from the brain's Dexie → graceful shutdown that closes the SQLite store.
 *
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { EventEmitter } from "node:events"

import type { OutputSink } from "../cli/output"
import { parseArgv } from "../cli/args"
import { __resetCliDbForTesting } from "../db/bootstrap"
import type { WebSocketLike } from "./bridge-client"
import { HEADLESS_CONTRACT_VERSION, HEADLESS_EXECUTION_HASH } from "./headless-contract-identity"
import { durabilityRoot, sqliteFile } from "./persistence/backend"
import { inspectSqliteStore } from "./persistence/sqlite"
import { hasLiveWriter } from "./persistence/writer-lock"
import { BRIDGE_PROTOCOL_VERSION } from "./protocol"
import { WorkerRpcPool, type WorkerRpcPoolOptions } from "@/lib/squads/workers/worker-rpc-pool"
import { getRemoteWorkerRuntime } from "@/lib/squads/workers/remote-worker-runtime"
import {
  actsForLine,
  countActiveBrainRuns,
  projectWorkerPlacement,
  resolveServeCollabConfig,
  runtimeStopBudget,
  serveCommand,
} from "./serve-command"
import type { HeadlessRuntimeContext } from "@/lib/headless/types"
import { getStorageRetentionSnapshot } from "@/lib/storage/retention"
import { brainBackup } from "../account-sync/headless-sync"
import { runScheduledBackupOnce } from "@/lib/data/backup-scheduler"

jest.mock("@/lib/storage/retention", () => ({
  getStorageRetentionSnapshot: jest.fn(() => null),
  startStorageRetentionSweeper: jest.fn(async () => () => undefined),
}))

const mockBootOrder: string[] = []
let mockRuntimeContext: HeadlessRuntimeContext | undefined
/** The boot replay gate as the runtimes found it when they started. */
let mockGateAtRuntimes: unknown
let mockBackupFailure = false
const mockCollabAdapter = {
  resolve: jest.fn().mockResolvedValue(null),
  refresh: jest.fn().mockResolvedValue(null),
  refreshAll: jest.fn().mockResolvedValue(null),
  local: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
}
jest.mock("./durability", () => {
  const actual = jest.requireActual("./durability")
  return {
    ...actual,
    startDurability: async (...args: unknown[]) => {
      const result = await actual.startDurability(...args)
      mockBootOrder.push("durability-restored")
      return result
    },
  }
})
let mockCollabInput: { person: () => unknown; localAccountId: string } | undefined
let mockCollabRebound: { from: string; to: string } | undefined
jest.mock("./collab-reader", () => ({
  startHeadlessCollabReader: async (input: { person: () => unknown; localAccountId: string }) => {
    mockBootOrder.push("collab-activated")
    mockCollabInput = input
    return {
      status: "active",
      runtime: mockCollabAdapter,
      ...(mockCollabRebound ? { rebound: mockCollabRebound } : {}),
      stop: () => undefined,
    }
  },
}))
const mockStopHostState = jest.fn()
jest.mock("@/lib/companion/desktop-write-source", () => ({
  ...jest.requireActual("@/lib/companion/desktop-write-source"),
  stopHostStateAuthority: async () => {
    const { getDb } = jest.requireActual("@/lib/db/schema")
    // The lease is a row: it can only be given up while the store is open.
    mockStopHostState(getDb().isOpen())
  },
}))
jest.mock("@/lib/headless/bootstrap", () => {
  const actual = jest.requireActual("@/lib/headless/bootstrap")
  return {
    ...actual,
    bootstrapHeadlessRuntimes: async (
      context: HeadlessRuntimeContext,
      now: () => number,
      onChange: (statuses: unknown[]) => void
    ) => {
      mockRuntimeContext = context
      mockGateAtRuntimes = (await import("@/lib/runtime/topics")).readTopic("recovery.boot")
      if (context.host === "person-brain") {
        expect(context.collab).toBeUndefined()
        const { personChatCapability } = await import("@/lib/headless/person-chat")
        expect(personChatCapability()).toEqual({ chat: "none", execution: "none" })
        const { getActiveRuntimeTargetContext } =
          await import("@/lib/runtime/runtime-target-context")
        expect(getActiveRuntimeTargetContext()).toMatchObject({
          accountId: context.localAccountId,
          targetId: "local-host",
        })
      } else {
        expect(context.collab).toBe(mockCollabAdapter)
        if (mockBackupFailure) {
          expect(() => context.backupFilesystem?.installationId).toThrow("Host backups unavailable")
        } else {
          expect(context.backupFilesystem?.installationId).toMatch(
            /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
          )
        }
      }
      mockBootOrder.push("runtimes-started")
      const result = await actual.bootstrapHeadlessRuntimes(context, now, onChange)
      // One runtime that cannot start, so the boot reports it degraded.
      const broken = {
        name: "broken-runtime",
        criticality: "required",
        state: "failed",
        error: "no backend",
        restartable: true,
        restarts: 0,
      }
      return {
        ...result,
        failed: [...result.failed, { name: "broken-runtime", error: new Error("no backend") }],
        status: () => [...result.status(), broken],
      }
    },
  }
})

type Listener = (event: { data?: unknown }) => void

describe("projectWorkerPlacement", () => {
  const worker = (manifest: Record<string, unknown>) =>
    ({ hostRef: "device:a", activeTurns: 1, manifest }) as never

  it("requires a canonical profile, Task Workspace, and a workspace binding", () => {
    const base = {
      taskWorkspace: { enabled: true },
      workspaceBindingRefs: ["repository:project:repo"],
      executionProfile: {},
    }
    expect(projectWorkerPlacement(worker(base))).toMatchObject({ placementReady: true })
    expect(
      projectWorkerPlacement({ ...(worker(base) as object), draining: true } as never)
    ).toMatchObject({ placementReady: false, placementReason: "worker_draining" })
    expect(projectWorkerPlacement(worker({ ...base, executionProfile: undefined }))).toMatchObject({
      placementReady: false,
      placementReason: "execution_profile_missing",
    })
    expect(
      projectWorkerPlacement(worker({ ...base, taskWorkspace: { enabled: false } }))
    ).toMatchObject({ placementReady: false, placementReason: "task_workspace_unavailable" })
    expect(projectWorkerPlacement(worker({ ...base, workspaceBindingRefs: [] }))).toMatchObject({
      placementReady: false,
      placementReason: "workspace_missing",
    })
  })
})

describe("resolveServeCollabConfig", () => {
  it("accepts endpoint selection but no token from the environment", () => {
    expect(
      resolveServeCollabConfig(
        {
          NODE_ENV: "test",
          COGNIA_COLLAB_URL: "https://collab.test",
          COGNIA_COLLAB_ORG_ID: "org_acme",
          COGNIA_COLLAB_TOKEN: "must-be-ignored",
        },
        "/missing"
      )
    ).toEqual({ url: "https://collab.test", orgId: "org_acme" })
  })

  it("refuses a half-configured endpoint", () => {
    expect(() =>
      resolveServeCollabConfig(
        { NODE_ENV: "test", COGNIA_COLLAB_URL: "https://collab.test" },
        "/missing"
      )
    ).toThrow()
  })
})

/** A scripted cognia-server: acks hellos, records responds. */
class FakeServerSocket implements WebSocketLike {
  static last: FakeServerSocket | null = null
  sent: string[] = []
  private listeners = new Map<string, Listener[]>()

  constructor(public url: string) {
    FakeServerSocket.last = this
    // The bridge attaches its listeners synchronously after construction.
    setTimeout(() => this.fire("open", {}), 0)
  }

  send(data: string): void {
    this.sent.push(data)
    const frame = JSON.parse(data) as { type: string; accountId?: string }
    if (frame.type === "hello") {
      setTimeout(
        () =>
          this.serverSend({
            v: BRIDGE_PROTOCOL_VERSION,
            type: "hello_ack",
            serverVersion: "0.0.0-test",
            protocol: BRIDGE_PROTOCOL_VERSION,
            accountId: frame.accountId,
            executionHash: HEADLESS_EXECUTION_HASH,
            contractVersion: HEADLESS_CONTRACT_VERSION,
          }),
        0
      )
    }
  }

  close(): void {
    this.fire("close", {})
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  fire(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  serverSend(frame: unknown): void {
    this.fire("message", { data: JSON.stringify(frame) })
  }

  responds(): Array<{ command: string; payload: Record<string, unknown> }> {
    return this.sent
      .map((s) => JSON.parse(s) as { type: string; command: string; payload: never })
      .filter((f) => f.type === "respond")
  }
}

/**
 * The control-plane half of the scripted server: an injected HTTP response
 * that supplies the required empty workflow recovery set and optional backup
 * key, then answers other calls with a non-retryable 404.
 *
 * Booting the brain activates the whole built-in plugin roster, and each
 * activation awaits host RPCs (`mirrorDeclaredPermissionsToLedger`,
 * `syncShellAllowlistToHost`, …). Pointed at a dead port those are *network*
 * errors, which the transport retries three times with 250/500/1000 ms backoff
 * — ~1.75 s burned per plugin permission, minutes across the roster. A 4xx is
 * terminal on the first attempt, so the boot keeps the same end state (the
 * mirrors are best-effort and still fail) without the backoff.
 */
async function startControlPlane(
  backupKey?: string
): Promise<{ url: string; close: () => Promise<void> }> {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/workflow_reload_in_flight_runs"))
      return Response.json({ result: [] })
    if (backupKey && String(url).endsWith("/secret_store_get"))
      return Response.json({ result: backupKey })
    return new Response(
      JSON.stringify({ code: "unknown_command", message: "not served by the test brain" }),
      { status: 404, headers: { "content-type": "application/json" } }
    )
  })
  return {
    url: "http://127.0.0.1:7999",
    close: async () => {
      fetchMock.mockRestore()
    },
  }
}

function sink(): OutputSink & { logs: string[] } {
  const logs: string[] = []
  return {
    logs,
    write: (s: string) => {
      logs.push(s)
    },
    error: (s: string) => {
      logs.push(`[err] ${s}`)
    },
    json: (value: unknown) => {
      logs.push(JSON.stringify(value))
    },
  }
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", ...extra } as NodeJS.ProcessEnv
}

/**
 * A throwaway account content key.
 *
 * `ensureHeadlessAccount` reads this from the REAL `process.env` (and deletes
 * it as it goes), because that is a deployment's interface for handing a
 * headless brain its key. This suite used to leave it unset, so the boot test
 * only passed on a machine that happened to export a valid one. Setting it here
 * makes the test say what a deployment must supply instead of inheriting it.
 */
const TEST_ACCOUNT_CONTENT_KEY = "a".repeat(64)

beforeEach(() => {
  mockRuntimeContext = undefined
  mockBackupFailure = false
  process.env.COGNIA_ACCOUNT_CONTENT_KEY = TEST_ACCOUNT_CONTENT_KEY
  jest.mocked(getStorageRetentionSnapshot).mockReturnValue(null)
})

afterEach(() => {
  delete process.env.COGNIA_ACCOUNT_CONTENT_KEY
})

describe("serveCommand", () => {
  it.each(["", "damaged identity", "00000000-0000-4000-8000-000000000001\n"])(
    "isolates installation identity %j failures to backups and reports runtime health",
    async (identity) => {
      __resetCliDbForTesting()
      mockBackupFailure = !identity.trim().startsWith("00000000-")
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-serve-backup-id-"))
      const identityPath = path.join(home, "installation-id")
      fs.writeFileSync(identityPath, identity, { mode: 0o600 })
      const controlPlane = await startControlPlane("test-host-backup-key")
      const out = sink()
      let verified = false
      let verificationError: unknown
      try {
        await expect(
          serveCommand(parseArgv(["serve", "--home", home]), {
            out,
            env: env({
              COGNIA_SERVER_URL: controlPlane.url,
              COGNIA_SERVICE_TOKEN: "backup-id-test",
              COGNIA_COLLAB_URL: "https://collab.test",
              COGNIA_COLLAB_ORG_ID: "org_acme",
            }),
            wsFactory: (url) => new FakeServerSocket(url),
            shutdown: Promise.resolve(),
            onStarted: async () => {
              try {
                const health = FakeServerSocket.last!.sent.map((frame) => JSON.parse(frame))
                  .filter((frame) => frame.type === "pong")
                  .at(-1)
                expect(health.bootstrapped).toBe(true)
                expect(health.failedRequiredRuntimes).not.toContain("backup-scheduler")
                if (mockBackupFailure) {
                  expect(
                    health.failedRuntimes.filter((name: string) => name === "backup-scheduler")
                  ).toEqual(["backup-scheduler"])
                  expect(out.logs.join("")).toContain("invalid_headless_installation_id")
                  const { saveSettings } = await import("@/lib/db/settings")
                  await saveSettings(
                    {
                      backupAutoSchedule: {
                        enabled: true,
                        dirPath: path.join(home, "backups"),
                        intervalDays: 1,
                        retainCount: 2,
                      },
                    },
                    { mirrorToHost: false }
                  )
                  const filesystem = mockRuntimeContext!.backupFilesystem!
                  await expect(
                    runScheduledBackupOnce({
                      filesystem,
                      messages: {
                        missingDestination: "missing destination",
                        autoKeyUnavailable: "missing key",
                        syncPassphraseLocked: "locked",
                        newerTitle: "newer",
                        newerBody: "newer backup",
                      },
                    })
                  ).resolves.toBe(false)
                  const { listBackupHistory } = await import("@/lib/db/backup-history")
                  expect(await listBackupHistory()).toEqual(
                    expect.arrayContaining([
                      expect.objectContaining({
                        success: false,
                        errorMessage: expect.stringContaining("Host backups unavailable"),
                      }),
                    ])
                  )
                  await expect(
                    brainBackup({
                      filesystem,
                      fallbackDir: path.join(home, "backups"),
                    })()
                  ).rejects.toThrow("Host backups unavailable")
                  expect(fs.existsSync(path.join(home, "backups"))).toBe(false)
                } else {
                  expect(health.failedRuntimes).not.toContain("backup-scheduler")
                  expect(out.logs.join("")).not.toContain("Host backups unavailable")
                  expect(mockRuntimeContext!.backupFilesystem!.installationId).toBe(identity.trim())
                }
                expect(fs.readFileSync(identityPath, "utf8")).toBe(identity)
                verified = true
              } catch (error) {
                // Let serve stop all actual runtimes even when an assertion fails.
                verificationError = error
              }
            },
          })
        ).resolves.toBe(0)
        if (verificationError) throw verificationError
        expect(verified).toBe(true)
        expect(out.logs.join("")).toContain("account local_acct_a unlocked")
        expect(out.logs.join("")).toContain("bridge connected")
      } finally {
        await controlPlane.close()
        const { __resetDbForTesting } = await import("@/lib/db/schema")
        __resetDbForTesting()
        __resetCliDbForTesting()
        fs.rmSync(home, { recursive: true, force: true })
      }
    },
    30_000
  )

  it("refuses --account without a value before unlocking anything", async () => {
    const out = sink()
    expect(
      await serveCommand(parseArgv(["serve", "--account"]), {
        out,
        env: env({
          COGNIA_SERVER_URL: "https://127.0.0.1:7999",
          COGNIA_SERVICE_TOKEN: "svc",
          COGNIA_LOCAL_ACCOUNT_ID: "elsewhere",
        }),
      })
    ).toBe(2)
    expect(out.logs.join("")).toContain("serve: --account needs a value")
    expect(out.logs.join("")).not.toContain("unlocked")
  })

  it("fails fast without a server url or a service token", async () => {
    const out = sink()
    expect(await serveCommand(parseArgv(["serve"]), { out, env: env() })).toBe(2)
    expect(
      await serveCommand(parseArgv(["serve"]), {
        out,
        env: env({ COGNIA_SERVER_URL: "https://127.0.0.1:7999" }),
      })
    ).toBe(2)
    expect(out.logs.join("")).toContain("COGNIA_SERVICE_TOKEN")
  })

  it("refuses an unknown brain profile before unlocking any account", async () => {
    const out = sink()
    const started = jest.fn()
    expect(
      await serveCommand(parseArgv(["serve"]), {
        out,
        env: env({
          COGNIA_SERVER_URL: "https://127.0.0.1:7999",
          COGNIA_SERVICE_TOKEN: "token",
          COGNIA_BRAIN_PROFILE: "operator",
        }),
        onStarted: started,
      })
    ).toBe(2)
    expect(out.logs.join("")).toContain("COGNIA_BRAIN_PROFILE")
    expect(out.logs.join("")).not.toContain("unlocked")
    expect(started).not.toHaveBeenCalled()
  })

  it("P5d activates the partition account runtime target before exposing HostState", async () => {
    __resetCliDbForTesting()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-p5d-serve-"))
    const uploadPath = path.join(home, "upload.bin")
    const uploadBytes = new Uint8Array([0, 128, 255])
    fs.writeFileSync(uploadPath, uploadBytes)
    const { hostFileReader, setExtensionHostFileReader } =
      await import("@/lib/browser/extension-engine")
    setExtensionHostFileReader(undefined)
    const accountId = "pb_693259bd42dbe0fbdd073e21"
    const signals = new EventEmitter()
    const fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 403 }))
    const out = sink()
    let verified = false
    // The CLI entry installs its own process table before `serve` runs.
    const { installCliExternalAgentHost } = await import("../runtime/external/host-branch")
    const { getInstalledExternalAgentHost } =
      await import("@/lib/ai/agent/external/host/installed-host")
    installCliExternalAgentHost()
    try {
      expect(
        await serveCommand(parseArgv(["serve", "--home", home]), {
          out,
          env: env({
            COGNIA_SERVER_URL: "http://127.0.0.1:7999",
            COGNIA_SERVICE_TOKEN: "p5d-token",
            COGNIA_BRAIN_PROFILE: "person",
            COGNIA_LOCAL_ACCOUNT_ID: accountId,
          }),
          wsFactory: (url) => new FakeServerSocket(url),
          proc: Object.assign(signals, { memoryUsage: process.memoryUsage }) as NodeJS.Process,
          onStarted: async () => {
            // p6e: a person brain never keeps the CLI's local process table.
            expect(getInstalledExternalAgentHost()).toBeNull()
            await expect(hostFileReader(uploadPath)).resolves.toEqual(uploadBytes)
            const { getActiveRuntimeTargetContext } =
              await import("@/lib/runtime/runtime-target-context")
            expect(getActiveRuntimeTargetContext()).toMatchObject({
              accountId,
              targetId: "local-host",
            })
            const { dispatchCommand } = await import("@/lib/companion/desktop-write-source")
            const manifest = (await dispatchCommand(
              "host_feature_manifest",
              {
                callerPartition: true,
                callerAccountId: accountId,
                authoritativeHostId: "host-p5d",
                callerDeviceGrants: ["client.read"],
              },
              undefined,
              true
            )) as { hostStateScope: unknown }
            expect(manifest.hostStateScope).toEqual({ accountId, runtimeTargetId: "local-host" })
            signals.emit("SIGTERM")
            expect(hasLiveWriter(durabilityRoot(home, accountId), "sqlite")).toBe(true)
            verified = true
          },
        })
      ).toBe(0)
      expect(verified).toBe(true)
      expect(hasLiveWriter(durabilityRoot(home, accountId), "sqlite")).toBe(false)
      expect(signals.listenerCount("SIGTERM")).toBe(0)
    } finally {
      setExtensionHostFileReader(undefined)
      fetchMock.mockRestore()
      const { __resetDbForTesting } = await import("@/lib/db/schema")
      __resetDbForTesting()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  describe("a person brain that never gets, or loses, its server", () => {
    const accountId = "pb_693259bd42dbe0fbdd073e21"
    let home: string
    let fetchMock: jest.SpyInstance
    beforeEach(() => {
      __resetCliDbForTesting()
      home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-serve-bridge-"))
      fetchMock = jest
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response("{}", { status: 403 }))
    })
    afterEach(async () => {
      fetchMock.mockRestore()
      const { __resetDbForTesting } = await import("@/lib/db/schema")
      __resetDbForTesting()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    })
    const personEnv = (extra: Record<string, string> = {}) =>
      env({
        COGNIA_SERVER_URL: "http://127.0.0.1:7999",
        COGNIA_SERVICE_TOKEN: "bridge-end-token",
        COGNIA_BRAIN_PROFILE: "person",
        COGNIA_LOCAL_ACCOUNT_ID: accountId,
        ...extra,
      })
    /** A server that answers the hello by dropping the connection or refusing the brain. */
    class EndingSocket extends FakeServerSocket {
      constructor(
        url: string,
        private readonly how: "drop" | "refuse"
      ) {
        super(url)
      }
      override send(): void {
        setTimeout(() => {
          if (this.how === "drop") this.close()
          else
            this.serverSend({
              v: BRIDGE_PROTOCOL_VERSION,
              type: "hello_refused",
              reason: "contract_mismatch",
              serverVersion: "9.9.9",
            })
        }, 0)
      }
    }
    const processWith = (signals: EventEmitter) =>
      Object.assign(signals, { memoryUsage: process.memoryUsage }) as unknown as NodeJS.Process
    const expectReleased = (signals: EventEmitter) => {
      expect(hasLiveWriter(durabilityRoot(home, accountId), "sqlite")).toBe(false)
      expect(signals.listenerCount("SIGTERM")).toBe(0)
    }

    it.each(["parent pipe", "SIGTERM"])(
      "stops on %s while the first connection is still being retried",
      async (source) => {
        const signals = new EventEmitter()
        const parentInput = new PassThrough()
        const onStarted = jest.fn()
        await expect(
          serveCommand(parseArgv(["serve", "--home", home]), {
            out: sink(),
            env: personEnv(source === "parent pipe" ? { COGNIA_BRAIN_PARENT_PIPE: "1" } : {}),
            wsFactory: (url) => {
              if (source === "parent pipe") parentInput.end()
              else signals.emit("SIGTERM")
              return new EndingSocket(url, "drop")
            },
            parentInput,
            proc: processWith(signals),
            onStarted,
          })
        ).resolves.toBe(0)
        expect(onStarted).not.toHaveBeenCalled()
        expectReleased(signals)
      },
      30_000
    )

    it("exits 78 when a reconnect is refused, after stopping what it runs", async () => {
      const out = sink()
      const signals = new EventEmitter()
      let sockets = 0
      await expect(
        serveCommand(parseArgv(["serve", "--home", home]), {
          out,
          env: personEnv(),
          wsFactory: (url) =>
            ++sockets === 1 ? new FakeServerSocket(url) : new EndingSocket(url, "refuse"),
          proc: processWith(signals),
          onStarted: () => FakeServerSocket.last!.close(),
        })
      ).rejects.toMatchObject({ name: "BridgeRefusedError", exitCode: 78 })
      expect(sockets).toBe(2)
      expect(out.logs.join("")).toContain("serve: stopped")
      expectReleased(signals)
    }, 30_000)

    it("closes its store when the first connection is refused", async () => {
      const signals = new EventEmitter()
      await expect(
        serveCommand(parseArgv(["serve", "--home", home]), {
          out: sink(),
          env: personEnv(),
          wsFactory: (url) => new EndingSocket(url, "refuse"),
          proc: processWith(signals),
        })
      ).rejects.toMatchObject({ exitCode: 78 })
      expectReleased(signals)
    }, 30_000)
  })

  it("boots, answers a sync-pull from Dexie, and persists through shutdown", async () => {
    const detach = jest.spyOn(WorkerRpcPool.prototype, "detach")
    mockBootOrder.length = 0
    mockStopHostState.mockClear()
    __resetCliDbForTesting()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-serve-e2e-"))
    const controlPlane = await startControlPlane()
    const out = sink()
    const parentInput = new PassThrough()

    const { getInstalledExternalAgentHost } =
      await import("@/lib/ai/agent/external/host/installed-host")

    const onStarted = async (): Promise<void> => {
      // Its agents that belong in a sandbox go to the server.
      expect(getInstalledExternalAgentHost()?.kind).toBe("serve")
      // Seed one session row in the brain's Dexie.
      const { getDb } = await import("@/lib/db/schema")
      const now = Date.now()
      await getDb()
        .table("sessions")
        .put({ id: "s-e2e", title: "from the brain", createdAt: now, updatedAt: now })

      // The server asks for it over the bridge.
      const server = FakeServerSocket.last!
      expect(server.url).toBe(`ws${controlPlane.url.slice(4)}/internal/bridge?token=svc-token-e2e`)
      const workerPool = getRemoteWorkerRuntime() as WorkerRpcPool
      const { sendFrame } = (workerPool as unknown as { options: WorkerRpcPoolOptions }).options
      const frameCount = () =>
        server.sent
          .map((frame) => JSON.parse(frame))
          .filter((frame) => frame.type === "worker_frame").length
      const before = frameCount()
      const refused = jest.fn(() => undefined)
      sendFrame("dropped", "stale frame", refused)
      expect(refused).toHaveBeenCalledTimes(1)
      expect(frameCount()).toBe(before)
      const finalized = '{"jsonrpc":"2.0","id":1}'
      const finalize = jest.fn(() => finalized)
      sendFrame("finalized", "stale frame", finalize)
      expect(finalize).toHaveBeenCalledTimes(1)
      expect(JSON.parse(server.sent.at(-1)!)).toMatchObject({
        type: "worker_frame",
        connectionId: "finalized",
        frame: finalized,
      })

      server.serverSend({
        v: 1,
        type: "worker_detach",
        connectionId: "detached-worker",
        hostRef: "device:a",
        reason: "authority_revoked",
      })
      expect(detach).toHaveBeenCalledWith("detached-worker", "authority_revoked")
      server.serverSend({
        v: 1,
        type: "event",
        event: "companion://sync-pull-request",
        payload: {
          request_id: "rid-e2e-1",
          table: "sessions",
          since: 0,
          account_id: "local_acct_a",
        },
      })

      // Await the respond frame.
      for (let i = 0; i < 100; i++) {
        const respond = server.responds().find((f) => f.payload.requestId === "rid-e2e-1")
        if (respond) {
          expect(respond.command).toBe("companion_sync_pull_response")
          expect(respond.payload.error).toBeNull()
          const delta = respond.payload.delta as { rows: Array<{ id: string }> }
          expect(delta.rows.some((row) => row.id === "s-e2e")).toBe(true)

          // Boot health is pushed without waiting for the server's heartbeat.
          const pongs = server.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "pong")
          expect(pongs[0]).toMatchObject({ bootstrapped: false })
          expect(pongs.at(-1)).toMatchObject({
            bootstrapped: true,
            failedRequiredRuntimes: expect.arrayContaining(["broken-runtime"]),
          })
          const pong = server.sent
            .map((s) => JSON.parse(s) as { type: string; failedRuntimes?: string[] })
            .filter((f) => f.type === "pong")
            .at(-1)
          expect(pong?.failedRuntimes).toContain("broken-runtime")

          const retention = jest.mocked(getStorageRetentionSnapshot)
          for (const status of ["failed", "partial", "blocked", "unknown"] as const) {
            retention.mockReturnValue({
              completedAt: Date.now(),
              results: [{ id: "agentTraces", removed: 0, status }],
            })
            server.serverSend({ v: 1, type: "ping" })
            await new Promise((resolve) => setTimeout(resolve, 10))
            const health = JSON.parse(
              server.sent.filter((s) => JSON.parse(s).type === "pong").at(-1)!
            )
            expect(
              health.failedRuntimes.filter((name: string) => name === "storage-retention")
            ).toEqual(["storage-retention"])
          }
          retention.mockReturnValue({
            completedAt: Date.now(),
            results: [{ id: "agentTraces", removed: 0, status: "completed-no-work" }],
          })
          server.serverSend({ v: 1, type: "ping" })
          await new Promise((resolve) => setTimeout(resolve, 10))
          const health = JSON.parse(
            server.sent.filter((s) => JSON.parse(s).type === "pong").at(-1)!
          )
          expect(health.failedRuntimes).not.toContain("storage-retention")
          retention.mockReturnValue(null)

          // And it answers the server's runtime list.
          server.serverSend({
            v: BRIDGE_PROTOCOL_VERSION,
            type: "event",
            event: "companion://runtime-control-request",
            payload: { request_id: "rid-runtimes", action: "list" },
          })
          for (let i = 0; i < 100; i++) {
            const answer = server.responds().find((f) => f.payload.requestId === "rid-runtimes")
            if (answer) {
              expect(answer.command).toBe("companion_runtime_control_response")
              const listed = answer.payload.runtimes as Array<{ name: string; state: string }>
              expect(listed).toContainEqual(
                expect.objectContaining({ name: "broken-runtime", state: "failed" })
              )
              break
            }
            if (i === 99) throw new Error("no runtime control answer arrived")
            await new Promise((r) => setTimeout(r, 20))
          }
          parentInput.end()
          return
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`no respond frame arrived; sent=${JSON.stringify(server.sent)}`)
    }

    mockCollabRebound = { from: "Ann (usr_ann)", to: "Bob (usr_bob)" }
    let code: number
    try {
      code = await serveCommand(parseArgv(["serve", "--home", home]), {
        out,
        env: env({
          COGNIA_SERVER_URL: controlPlane.url,
          COGNIA_SERVICE_TOKEN: "svc-token-e2e",
          COGNIA_BRAIN_PARENT_PIPE: "1",
          // Account sync on, with a CLI home that holds no sign-in.
          COGNIA_ACCOUNT_SYNC: "1",
          COGNIA_HOME: path.join(home, "cli-home"),
          COGNIA_COLLAB_URL: "https://collab.test",
          COGNIA_COLLAB_ORG_ID: "org_acme",
        }),
        wsFactory: (url) => new FakeServerSocket(url),
        parentInput,
        onStarted,
      })
    } finally {
      detach.mockRestore()
      await controlPlane.close()
    }

    expect(code).toBe(0)
    expect(getInstalledExternalAgentHost()).toBeNull()
    expect(mockBootOrder).toEqual(["durability-restored", "collab-activated", "runtimes-started"])
    // The next start need not wait for this one's Host state lease to lapse.
    expect(mockStopHostState.mock.calls).toEqual([[true]])
    const joined = out.logs.join("")
    expect(joined).not.toContain("failed to start: browser-companion-agent")
    expect(joined).toContain("bridge connected")
    expect(joined).toContain("desktop-sync-source")
    expect(joined).toContain("account-sync")
    expect(joined).toContain(
      "account sync: not signed in; run `cognia-agent logto login --account local_acct_a`"
    )
    expect(joined).toContain(
      "serve: account local_acct_a is not signed in; run `cognia-agent logto login --account local_acct_a`"
    )
    expect(joined).toContain("account local_acct_a unlocked (from default)")
    expect(joined).toContain(
      "serve: account local_acct_a now acts for Bob (usr_bob) (was Ann (usr_ann)); its collaboration read cursors were reset"
    )
    // The readers share the pin; nobody is bound, so it pins nobody.
    expect(mockCollabInput?.localAccountId).toBe("local_acct_a")
    expect(mockCollabInput?.person()).toBeNull()
    mockCollabRebound = undefined

    // The brain persisted the seeded row in its default store (ADR-0224).
    expect(joined).toContain("serve: durability sqlite-v5")
    const root = durabilityRoot(home, "local_acct_a")
    expect(fs.existsSync(sqliteFile(root))).toBe(true)
    expect(fs.existsSync(path.join(root, "backend-manifest.json"))).toBe(false)
    const inspected = inspectSqliteStore(root)
    const [primaryDatabaseName] = Object.keys(inspected.dbs)
    expect(primaryDatabaseName).toBeDefined()
    const sessions = (inspected.dbs[primaryDatabaseName!].rows.sessions ?? []).map(
      (r) => r.value as { id: string }
    )
    expect(sessions.some((session) => session.id === "s-e2e")).toBe(true)

    const { __resetDbForTesting } = await import("@/lib/db/schema")
    __resetDbForTesting()
    __resetCliDbForTesting()
    fs.rmSync(home, { recursive: true, force: true })
  }, 30_000)

  it("holds interrupted work under the start's decision until the server releases it (ADR-0260)", async () => {
    __resetCliDbForTesting()
    mockBackupFailure = false
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-serve-recovery-"))
    fs.writeFileSync(path.join(home, "installation-id"), "00000000-0000-4000-8000-000000000001\n", {
      mode: 0o600,
    })
    const recoveryDir = path.join(home, "diagnostics", "recovery")
    const controlPlane = await startControlPlane("test-host-recovery-key")
    const out = sink()
    let verificationError: unknown
    let verified = false
    const { __resetTopicsForTesting, readTopic } = await import("@/lib/runtime/topics")
    __resetTopicsForTesting()
    try {
      await expect(
        serveCommand(parseArgv(["serve", "--home", home]), {
          out,
          env: env({
            COGNIA_SERVER_URL: controlPlane.url,
            COGNIA_SERVICE_TOKEN: "recovery-test",
            COGNIA_COLLAB_URL: "https://collab.test",
            COGNIA_COLLAB_ORG_ID: "org_acme",
            COGNIA_STARTUP_DECISION: JSON.stringify({
              bootId: "boot-7",
              revision: 3,
              mode: "safe",
              skipUserPlugins: true,
              skipUserPluginsReason: "safeBoot",
              plugins: [],
              replaysHeld: true,
              safeBoot: { reason: "restartBudget", enteredAt: 1, entry: "automatic" },
            }),
            COGNIA_RECOVERY_DIR: recoveryDir,
          }),
          wsFactory: (url) => new FakeServerSocket(url),
          shutdown: Promise.resolve(),
          onStarted: async () => {
            try {
              // Shut before the first runtime started.
              expect(mockGateAtRuntimes).toEqual({ allowed: false, reason: "safeBoot" })
              const server = FakeServerSocket.last!
              server.serverSend({ v: BRIDGE_PROTOCOL_VERSION, type: "ping", ts: 1 })
              const pong = server.sent
                .map((frame) => JSON.parse(frame))
                .filter((frame) => frame.type === "pong")
                .at(-1)
              expect(pong).toMatchObject({
                heldPlugins: expect.any(Number),
                heldReplays: expect.any(Number),
              })
              server.serverSend({
                v: BRIDGE_PROTOCOL_VERSION,
                type: "event",
                event: "recovery://boot",
                payload: { replaysHeld: false, revision: 4 },
              })
              expect(readTopic("recovery.boot")).toEqual({ allowed: true })
              verified = true
            } catch (error) {
              verificationError = error
            }
          },
        })
      ).resolves.toBe(0)
      if (verificationError) throw verificationError
      expect(verified).toBe(true)
    } finally {
      await controlPlane.close()
      const { __resetDbForTesting } = await import("@/lib/db/schema")
      __resetDbForTesting()
      __resetCliDbForTesting()
      __resetTopicsForTesting()
      const { __resetPluginRuntimeForTesting } = await import("../plugin/plugin-runtime")
      __resetPluginRuntimeForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("runtimeStopBudget", () => {
  it("leaves part of the Host's stop grace for closing the store", () => {
    expect(runtimeStopBudget({ COGNIA_BRAIN_STOP_GRACE_MS: "20000" })).toBe(15_000)
  })

  it("sets no limit when no Host is waiting", () => {
    expect(runtimeStopBudget({})).toBeUndefined()
  })
})

describe("actsForLine", () => {
  const files = (entries: Record<string, string>) => ({
    read: (file: string) => entries[file] ?? null,
    write: () => undefined,
    remove: () => undefined,
    mkdirp: () => undefined,
    listDirs: () => [],
  })
  const dir = path.join("/h", "accounts", "acct")
  const person = JSON.stringify({
    issuer: "https://id.test",
    subject: "usr_ann",
    displayName: "Ann",
    boundAt: 1,
  })

  it("names the bound person, and whether the account is signed in as them", () => {
    expect(
      actsForLine(
        "/h",
        "acct",
        files({ [path.join(dir, "person.json")]: person, [path.join(dir, "logto.json")]: "{}" })
      )
    ).toBe("account acct acts for Ann (usr_ann) at https://id.test")
    expect(actsForLine("/h", "acct", files({ [path.join(dir, "person.json")]: person }))).toBe(
      "account acct acts for Ann (usr_ann) at https://id.test (signed out; run `cognia-agent logto login --account acct` as this person)"
    )
  })

  it("says when the account was never bound, or its binding cannot be read", () => {
    expect(actsForLine("/h", "acct", files({}))).toBe(
      "account acct is not signed in; run `cognia-agent logto login --account acct`"
    )
    expect(
      actsForLine("/h", "acct", files({ [path.join(dir, "person.json")]: "garbage" }))
    ).toMatch(/^account acct acts for nobody: .*not a readable binding/)
  })
})

describe("countActiveBrainRuns (A4)", () => {
  it("counts paired remote external runs and scheduled work in addition to broker runs", () => {
    expect(
      countActiveBrainRuns({
        broker: () => 0,
        remoteExternal: () => 1,
        scheduler: () => 2,
      })
    ).toBe(3)
    expect(
      countActiveBrainRuns({
        broker: () => 2,
        remoteExternal: () => 1,
        scheduler: () => 0,
      })
    ).toBe(3)
    expect(
      countActiveBrainRuns({
        broker: () => 0,
        remoteExternal: () => 0,
        scheduler: () => 0,
      })
    ).toBe(0)
  })
})
