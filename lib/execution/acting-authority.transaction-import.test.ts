/** @jest-environment jsdom */
import "fake-indexeddb/auto"

it("protects cold dynamic imports with Dexie.waitFor when startJobExecutionRun runs inside an active transaction", async () => {
  jest.resetModules()
  const { default: Dexie } = await import("dexie")
  const { createRecreatedDbTestFixture } = await import("@/lib/db/test-fixture")
  const { getDb } = await import("@/lib/db/schema")
  const fixture = createRecreatedDbTestFixture({ seeded: false })
  await fixture.initialize()
  const waitForSpy = jest.spyOn(Dexie, "waitFor")
  try {
    const db = getDb()
    const { startJobExecutionRun } = await import("./acting-authority")
    await db.transaction(
      "rw",
      [db.outboundQueue, db.executionRuns, db.executionRunEvents, db.notificationProjectionWork],
      async () => {
        // Trigger lazy IDBTransaction instantiation before cold dynamic imports.
        await db.executionRuns.get("probe")
        await startJobExecutionRun(
          "outbound:cold-job-1",
          { automation: "service" },
          { delivery: true }
        )
      }
    )

    // Cold dynamic imports (`execution-runs`, `run-authority`, `personal-egress`, `schema`)
    // MUST hold the active transaction via Dexie.waitFor so real browsers/WebKit never
    // auto-commit the transaction while fetching async Webpack chunks.
    expect(waitForSpy).toHaveBeenCalled()
    expect(await db.executionRuns.get("execution:job:outbound:cold-job-1")).toMatchObject({
      id: "execution:job:outbound:cold-job-1",
      kind: "job",
      status: "running",
    })
  } finally {
    waitForSpy.mockRestore()
    await fixture.dispose()
  }
})

it("avoids dynamic imports inside the transaction once preloadJobExecutionRunModules has run", async () => {
  jest.resetModules()
  const { default: Dexie } = await import("dexie")
  const { createRecreatedDbTestFixture } = await import("@/lib/db/test-fixture")
  const { getDb } = await import("@/lib/db/schema")
  const fixture = createRecreatedDbTestFixture({ seeded: false })
  await fixture.initialize()
  try {
    const authority = await import("./acting-authority")
    expect(typeof authority.preloadJobExecutionRunModules).toBe("function")
    await authority.preloadJobExecutionRunModules()

    const waitForSpy = jest.spyOn(Dexie, "waitFor")
    try {
      const db = getDb()
      await db.transaction(
        "rw",
        [db.outboundQueue, db.executionRuns, db.executionRunEvents, db.notificationProjectionWork],
        async () => {
          await db.executionRuns.get("probe")
          await authority.startJobExecutionRun(
            "outbound:warm-job-1",
            { automation: "service" },
            { delivery: true }
          )
        }
      )

      expect(waitForSpy).not.toHaveBeenCalled()
      expect(await db.executionRuns.get("execution:job:outbound:warm-job-1")).toMatchObject({
        id: "execution:job:outbound:warm-job-1",
        kind: "job",
        status: "running",
      })
    } finally {
      waitForSpy.mockRestore()
    }
  } finally {
    await fixture.dispose()
  }
})

it("holds a real fake-indexeddb transaction open across a macrotask delay when waitFor wraps an async import", async () => {
  const { default: Dexie } = await import("dexie")
  const { createRecreatedDbTestFixture } = await import("@/lib/db/test-fixture")
  const { getDb } = await import("@/lib/db/schema")
  const fixture = createRecreatedDbTestFixture({ seeded: false })
  await fixture.initialize()
  try {
    const db = getDb()
    // Demonstrate the failure mode: an unprotected macrotask inside a Dexie transaction
    // causes IndexedDB to finish the transaction before the subsequent read/write.
    await expect(
      db.transaction("rw", [db.executionRuns], async () => {
        await db.executionRuns.get("probe")
        await new Promise((resolve) => setTimeout(resolve, 15))
        await db.executionRuns.get("after-macrotask")
      })
    ).rejects.toMatchObject({ name: "TransactionInactiveError" })

    // With Dexie.waitFor, the same macrotask delay keeps the transaction active.
    await expect(
      db.transaction("rw", [db.executionRuns], async () => {
        await db.executionRuns.get("probe")
        await Dexie.waitFor(new Promise((resolve) => setTimeout(resolve, 15)))
        await db.executionRuns.get("after-macrotask")
      })
    ).resolves.toBeUndefined()
  } finally {
    await fixture.dispose()
  }
})
