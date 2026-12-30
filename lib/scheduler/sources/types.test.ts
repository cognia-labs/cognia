/** @jest-environment jsdom */
import { localDataSource, pairedSchedulerDataSource } from "@/lib/scheduler/scheduler-data-source"
import { createAppSource, createPluginTaskSource } from "./app-source"
import { createConnectorSource } from "./connector-source"
import { sourceArgs, type ScheduledItemSource } from "./types"

it("passes the selected precondition only for a versioned source row", () => {
  const actionTarget = {
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: null,
  }
  expect(sourceArgs({ sourceId: "task", actionTarget })).toEqual(["task", actionTarget])
  expect(sourceArgs({ sourceId: "native", systemTarget: "reviewed" })).toEqual([
    "native",
    "reviewed",
  ])
  expect(sourceArgs({ sourceId: "workflow" })).toEqual(["workflow"])
})

it("exposes a shared history stream only to sources on the same host", () => {
  let target = localDataSource
  const deps = { dataSource: () => target }
  const app: ScheduledItemSource = createAppSource(deps)
  const plugin: ScheduledItemSource = createPluginTaskSource(deps)
  const connector: ScheduledItemSource = createConnectorSource()
  expect(app.sharedTaskRuns).toEqual(expect.any(Function))
  expect(plugin.sharedTaskRuns).toBe(app.sharedTaskRuns)
  expect(connector.sharedTaskRuns).toBe(app.sharedTaskRuns)
  expect(connector.listExtraRuns).toEqual(expect.any(Function))
  target = Object.assign(Object.create(pairedSchedulerDataSource), { getRunSnapshot: jest.fn() })
  expect(app.sharedTaskRuns).toEqual(expect.any(Function))
  expect(plugin.sharedTaskRuns).toBe(app.sharedTaskRuns)
  expect(app.sharedTaskRuns).not.toBe(connector.sharedTaskRuns)
  expect(app.sharedRunsLive).toBe(false)
  expect(plugin.sharedRunsLive).toBe(false)
  expect(connector.sharedTaskRuns).toEqual(expect.any(Function))
  expect(connector.liveRuns).toBe(true)
})
