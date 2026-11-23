/** @jest-environment node */
import "fake-indexeddb/auto"
import { CogniaDB } from "@/lib/db/schema"
import { buildCogniaPerfPackage } from "./package-format"
import {
  exportPerformanceCapture,
  importPerformanceCapture,
  preparePerformanceRawExport,
  readPerformanceCaptureFrames,
  readPerformanceCaptureMetadata,
} from "./capture-portability"
import { expectedIntervals } from "./capture-analysis"
import { PerformanceCaptureSession } from "./capture-service"
import { PERF_METRIC_SCHEMA_VERSION } from "./metric-catalog"
import { encryptPerformanceArtifact } from "./capture-crypto"
import { getPerformanceSecurityGeneration } from "./security-generation"
import { PerformanceQuotaManager } from "./quota"
import { CogniaAccountRegistryDB } from "@/lib/accounts/account-db"
import { PERF_WIRE_VERSION, type PerfFrame, type PerfSourceDescriptor } from "./backend/types"

const frame: PerfFrame = {
  wireVersion: PERF_WIRE_VERSION,
  sourceId: "renderer:source",
  targetId: "origin-target",
  routingGeneration: 8,
  hostInstanceId: "document",
  samplingSessionId: "session",
  sequence: 1,
  requestedIntervalMs: 1000,
  actualIntervalMs: 1000,
  monotonicElapsedMs: 1000,
  wallStartMs: 100,
  wallEndMs: 1100,
  collectionDurationMs: 1,
  missedTicks: 0,
  flags: { reset: true, discontinuity: false, counterReset: false, sourceRestarted: true },
  processes: [],
  runtime: {
    workers: 0,
    aliveTasks: 0,
    globalQueueDepth: 0,
    blockingThreads: 0,
    blockingQueueDepth: 0,
    spawnedTasksCount: 0,
    budgetForcedYieldCount: 0,
    workerStealCount: 0,
    workerParkCount: 0,
    workerOverflowCount: 0,
    busyPct: 0,
    perWorkerBusyPct: [],
  },
  topSpans: [],
  systemMemory: null,
  managed: [],
}

it("imports through an invisible row and exposes only the final ready provenance", async () => {
  const db = new CogniaDB(`perf-portability-${crypto.randomUUID()}`)
  const registry = new CogniaAccountRegistryDB()
  const quota = new PerformanceQuotaManager(registry)
  const packageBytes = await buildCogniaPerfPackage({
    capture: {
      originalId: "origin-capture",
      digest: "a".repeat(64),
      wireVersion: 1,
      metricSchemaVersion: 1,
      sourceKind: "renderer",
    },
    redactionMode: "redacted",
    producerFingerprint: "producer",
    issuedAt: "2026-08-13T00:00:00.000Z",
    entries: [
      {
        path: "samples/000000.json",
        contentType: "application/vnd.cognia.perf-frames+json",
        bytes: new TextEncoder().encode(JSON.stringify([frame])),
      },
    ],
  })
  const id = await importPerformanceCapture({
    db,
    quota,
    localAccountId: "account-a",
    targetDatabase: db.name,
    targetId: "destination-target",
    key: crypto.getRandomValues(new Uint8Array(32)),
    packageBytes,
    now: 2_000,
  })
  expect(id).not.toBe("origin-capture")
  expect(await db.performanceCaptures.get(id)).toMatchObject({
    status: "ready",
    targetId: "destination-target",
    originalCaptureId: "origin-capture",
    originalDigest: "a".repeat(64),
    trustState: "origin-unverified",
    frameCount: 1,
  })
  expect(await db.performanceCaptureChunks.where("captureId").equals(id).count()).toBe(1)
  expect(await quota.usage("account-a")).toBeGreaterThan(0)
  quota.close()
  await db.delete()
  await registry.delete()
})

it("keeps the recorded window through export and import, so coverage keeps its denominator (audit A05)", async () => {
  ;(globalThis as { __COGNIA_DB_FULL_SCHEMA__?: boolean }).__COGNIA_DB_FULL_SCHEMA__ = true
  const db = new CogniaDB(`perf-portability-window-${crypto.randomUUID()}`)
  const registry = new CogniaAccountRegistryDB(`perf-registry-${crypto.randomUUID()}`)
  const quota = new PerformanceQuotaManager(registry)
  const key = crypto.getRandomValues(new Uint8Array(32))
  const source: PerfSourceDescriptor = {
    wireVersion: PERF_WIRE_VERSION,
    sourceId: "renderer:source",
    kind: "renderer",
    hostInstanceId: "document",
    runtimeKind: "browser",
    build: { version: "1", commit: null, profile: "production" },
    metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
    capabilities: ["renderer.fps"],
    clock: { kind: "performance-time-origin", originWallMs: 0 },
    connection: { state: "live", changedAtMs: 0, detail: null },
  }
  let clock = 0
  const session = await PerformanceCaptureSession.start({
    accountId: "account-a",
    targetDatabase: db.name,
    targetId: "origin-target",
    routingGeneration: 8,
    source,
    requestedCadenceMs: 1000,
    key,
    db,
    quota,
    now: () => clock,
    setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: jest.fn(),
  })
  // A 100 s capture that received only 10 frames.
  for (let sequence = 1; sequence <= 10; sequence += 1) {
    await session.append({
      ...frame,
      sequence,
      wallStartMs: (sequence - 1) * 1000,
      wallEndMs: sequence * 1000,
      flags: { ...frame.flags, reset: sequence === 1, sourceRestarted: false },
    })
  }
  clock = 100_000
  await session.stop()
  const original = (await db.performanceCaptures.get(session.id))!
  const readFrames = (captureId: string) =>
    readPerformanceCaptureFrames({
      db,
      localAccountId: "account-a",
      targetDatabase: db.name,
      captureId,
      key,
    })
  expect(
    expectedIntervals({ row: original, frames: await readFrames(session.id), metadata: null })
  ).toBe(100)

  const packageBytes = await exportPerformanceCapture({
    db,
    localAccountId: "account-a",
    targetDatabase: db.name,
    captureId: session.id,
    key,
    producerFingerprint: "producer",
  })
  const importedId = await importPerformanceCapture({
    db,
    quota,
    localAccountId: "account-a",
    targetDatabase: db.name,
    targetId: "destination-target",
    key,
    packageBytes,
    now: 200_000,
  })
  const imported = (await db.performanceCaptures.get(importedId))!
  expect(imported).toMatchObject({
    startedAt: original.startedAt,
    stoppedAt: 100_000,
    gapCount: original.gapCount,
    stopReason: "manual",
    frameCount: 10,
    metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
  })
  const frames = await readFrames(importedId)
  expect(frames).toHaveLength(10)
  // 10 of 100, not 10 of 10.
  expect(expectedIntervals({ row: imported, frames, metadata: null })).toBe(100)

  quota.close()
  await db.delete()
  await registry.delete()
  delete (globalThis as { __COGNIA_DB_FULL_SCHEMA__?: boolean }).__COGNIA_DB_FULL_SCHEMA__
})

it("rejects a current-schema package that lost its capture window", async () => {
  const db = new CogniaDB(`perf-portability-nowindow-${crypto.randomUUID()}`)
  const registry = new CogniaAccountRegistryDB(`perf-registry-${crypto.randomUUID()}`)
  const quota = new PerformanceQuotaManager(registry)
  const packageBytes = await buildCogniaPerfPackage({
    capture: {
      originalId: "no-window",
      digest: "e".repeat(64),
      wireVersion: 1,
      metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
      sourceKind: "renderer",
    },
    redactionMode: "redacted",
    producerFingerprint: "producer",
    issuedAt: "2026-11-23T00:00:00.000Z",
    entries: [
      {
        path: "samples/000000.json",
        contentType: "application/vnd.cognia.perf-frames+json",
        bytes: new TextEncoder().encode(JSON.stringify([frame])),
      },
    ],
  })
  await expect(
    importPerformanceCapture({
      db,
      quota,
      localAccountId: "account-c",
      targetDatabase: db.name,
      targetId: "destination-target",
      key: crypto.getRandomValues(new Uint8Array(32)),
      packageBytes,
    })
  ).rejects.toThrow("cognia-perf-capture-window-missing")
  expect(await db.performanceCaptures.count()).toBe(0)
  expect(await quota.usage("account-c")).toBe(0)
  quota.close()
  await db.delete()
  await registry.delete()
})

it("rejects malformed frame payloads before exposing any capture row", async () => {
  const db = new CogniaDB(`perf-portability-invalid-${crypto.randomUUID()}`)
  const registry = new CogniaAccountRegistryDB()
  const quota = new PerformanceQuotaManager(registry)
  const packageBytes = await buildCogniaPerfPackage({
    capture: {
      originalId: "bad",
      digest: "b".repeat(64),
      wireVersion: 1,
      metricSchemaVersion: 1,
      sourceKind: "renderer",
    },
    redactionMode: "redacted",
    producerFingerprint: "producer",
    issuedAt: "2026-08-13T00:00:00.000Z",
    entries: [
      {
        path: "samples/000000.json",
        contentType: "application/vnd.cognia.perf-frames+json",
        bytes: new TextEncoder().encode(JSON.stringify([{ sequence: 1 }])),
      },
    ],
  })
  await expect(
    importPerformanceCapture({
      db,
      quota,
      localAccountId: "account-b",
      targetDatabase: db.name,
      targetId: "destination-target",
      key: crypto.getRandomValues(new Uint8Array(32)),
      packageBytes,
    })
  ).rejects.toThrow(/frame-schema-invalid/)
  expect(await db.performanceCaptures.count()).toBe(0)
  expect(await quota.usage("account-b")).toBe(0)
  quota.close()
  await db.delete()
  await registry.delete()
})

it("binds raw export confirmation to the capture digest and explicit attachments", async () => {
  const db = new CogniaDB(`perf-portability-raw-${crypto.randomUUID()}`)
  await db.performanceCaptures.put({
    id: "capture-a",
    status: "ready",
    purpose: "capture",
    sourceKind: "renderer",
    sourceId: "renderer:source",
    hostInstanceId: "document",
    targetId: "target-a",
    routingGeneration: 1,
    wireVersion: 1,
    metricSchemaVersion: 1,
    capabilityBits: "renderer.fps",
    startedAt: 1,
    updatedAt: 2,
    pinned: 0,
    payloadBytes: 10,
    attachmentBytes: 20,
    frameCount: 1,
    gapCount: 0,
    digest: "c".repeat(64),
  })
  await db.performanceCaptureAttachments.put({
    id: "attachment-a",
    captureId: "capture-a",
    ordinal: 3,
    byteCount: 20,
    contentType: "application/octet-stream",
    iv: new ArrayBuffer(12),
    ciphertext: new ArrayBuffer(20),
    digest: "d".repeat(64),
  })

  const withoutAttachment = await preparePerformanceRawExport({ db, captureId: "capture-a" })
  const withAttachment = await preparePerformanceRawExport({
    db,
    captureId: "capture-a",
    attachmentIds: ["attachment-a"],
  })
  expect(withAttachment.manifestDigest).toBe("c".repeat(64))
  expect(withAttachment.attachmentIds).toEqual(["attachment-a"])
  expect(withAttachment.confirmation).not.toBe(withoutAttachment.confirmation)

  await expect(
    preparePerformanceRawExport({
      db,
      captureId: "capture-a",
      attachmentIds: ["other-capture-attachment"],
    })
  ).rejects.toThrow("performance-capture-attachment-invalid")
  await db.delete()
})

describe("readPerformanceCaptureMetadata", () => {
  async function seed(metadata: unknown, withEnvelope = true) {
    const db = new CogniaDB(`perf-metadata-${crypto.randomUUID()}`)
    const key = crypto.getRandomValues(new Uint8Array(32))
    const envelope = await encryptPerformanceArtifact(
      key,
      new TextEncoder().encode(JSON.stringify(metadata)),
      {
        accountId: "account-a",
        targetDatabase: db.name,
        captureId: "capture-1",
        ordinal: -1,
        contentType: "application/vnd.cognia.perf-metadata+json",
      },
      getPerformanceSecurityGeneration()
    )
    const owned = (bytes: Uint8Array) =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    await db.performanceCaptures.add({
      id: "capture-1",
      status: "ready",
      purpose: "capture",
      sourceKind: "renderer",
      sourceId: "renderer:source",
      hostInstanceId: "document",
      targetId: "target",
      routingGeneration: 0,
      wireVersion: 1,
      metricSchemaVersion: 1,
      capabilityBits: "",
      startedAt: 0,
      updatedAt: 0,
      pinned: 0,
      payloadBytes: 0,
      attachmentBytes: 0,
      frameCount: 0,
      gapCount: 0,
      ...(withEnvelope
        ? {
            metadataContentType: "application/vnd.cognia.perf-metadata+json" as const,
            metadataIv: owned(envelope.iv),
            metadataCiphertext: owned(envelope.ciphertext),
          }
        : {}),
    })
    return { db, key }
  }

  it("decrypts the source descriptor and cadence the capture was started with", async () => {
    const source = { sourceId: "renderer:source", runtimeKind: "browser", kind: "renderer" }
    const { db, key } = await seed({
      source,
      environment: { os: "mac" },
      requestedCadenceMs: 500,
      budget: null,
      executionAssociation: { version: 1, relationship: "explicit", runId: "r", traceId: "t" },
    })
    await expect(
      readPerformanceCaptureMetadata({
        db,
        localAccountId: "account-a",
        targetDatabase: db.name,
        captureId: "capture-1",
        key,
      })
    ).resolves.toEqual({
      source,
      environment: { os: "mac" },
      requestedCadenceMs: 500,
      budget: null,
      executionAssociation: { version: 1, relationship: "explicit", runId: "r", traceId: "t" },
    })
  })

  it("returns null for a capture without an envelope and drops malformed fields", async () => {
    const missing = await seed({}, false)
    await expect(
      readPerformanceCaptureMetadata({
        db: missing.db,
        localAccountId: "account-a",
        targetDatabase: missing.db.name,
        captureId: "capture-1",
        key: missing.key,
      })
    ).resolves.toBeNull()

    const malformed = await seed({
      source: "nope",
      requestedCadenceMs: "fast",
      executionAssociation: { version: 1, relationship: "explicit", runId: "invalid\nidentity" },
    })
    await expect(
      readPerformanceCaptureMetadata({
        db: malformed.db,
        localAccountId: "account-a",
        targetDatabase: malformed.db.name,
        captureId: "capture-1",
        key: malformed.key,
      })
    ).resolves.toEqual({ source: null, requestedCadenceMs: null, environment: null, budget: null })
  })
})
