/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { createDbTestFixture } from "./test-fixture"
import { cancelJob, claimNextQueuedJob, createTwinJob, getTwinJob, pauseJob } from "./twin-jobs"
import {
  __resetActiveTwinJobsForTesting,
  isTwinJobInterrupted,
  registerActiveTwinJob,
  throwIfTwinJobInterrupted,
} from "@/lib/twin/job-control"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)

beforeEach(async () => {
  await fixture.restore()
  __resetActiveTwinJobsForTesting()
})

it("cooperatively interrupts an active job when it is paused", async () => {
  const job = await createTwinJob({ twinId: "twin-1", kind: "ingest", sourceIds: [] })
  const active = registerActiveTwinJob(job.id)

  await pauseJob(job.id)

  expect(() => throwIfTwinJobInterrupted(active.signal)).toThrow("pause")
  try {
    throwIfTwinJobInterrupted(active.signal)
  } catch (error) {
    expect(isTwinJobInterrupted(error)).toBe(true)
  }
  expect(await getTwinJob(job.id)).toMatchObject({ status: "paused", phase: "paused" })
})

it("updates an inactive job when it is cancelled", async () => {
  const job = await createTwinJob({ twinId: "twin-1", kind: "distill", sourceIds: [] })

  await cancelJob(job.id, "user request")

  expect(await getTwinJob(job.id)).toMatchObject({
    status: "failed",
    phase: "cancelled",
    errorMessage: "[USER_CANCELLED] user request",
  })
})

it("claims only the kinds asked for, leaving the others queued", async () => {
  const distill = await createTwinJob({
    twinId: "twin-1",
    kind: "distill",
    sourceIds: [],
    queuedAt: 1,
  })
  const ingest = await createTwinJob({
    twinId: "twin-1",
    kind: "ingest",
    sourceIds: [],
    queuedAt: 2,
  })

  // A worker without a distill model claims the newer ingest, not the older distill.
  expect(await claimNextQueuedJob("twin-1", 10, ["ingest"])).toMatchObject({ id: ingest.id })
  expect(await getTwinJob(distill.id)).toMatchObject({ status: "queued" })
  expect(await claimNextQueuedJob("twin-1", 10, ["ingest"])).toBeUndefined()
  // Without a filter every kind is claimable, oldest first.
  expect(await claimNextQueuedJob("twin-1", 10)).toMatchObject({ id: distill.id })
})
