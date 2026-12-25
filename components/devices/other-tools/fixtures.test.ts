import type { DiscoveryRecordKind } from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"

import { checkReadResult } from "@/lib/plugin/discovery/records"

import {
  answered,
  demoOverview,
  httpRecords,
  httpSource,
  mcpSource,
  programRecords,
  programSource,
} from "./fixtures"

const EVERY_KIND: DiscoveryRecordKind[] = ["service", "worktree", "project", "host", "environment"]

// The tests of this folder prove little when a Host would never send these rows.
it.each([
  ["a program", programRecords],
  ["an HTTP server", httpRecords],
])("has rows of %s as the Host lets them through", (_kind, rows) => {
  const sent = rows.map(({ workspaceId: _workspaceId, ...record }) => record)
  expect(checkReadResult({ records: sent, complete: true }, EVERY_KIND, true)).toEqual({
    records: sent,
    complete: true,
  })
})

it("has one source of each kind, each with a kind to add it again", () => {
  expect(demoOverview.sources).toEqual([programSource, httpSource, mcpSource])
  expect(demoOverview.sources.map(({ kind }) => kind)).toEqual(["program", "http", "mcp"])
  expect(demoOverview.kinds.map(({ declarationId }) => declarationId)).toEqual(
    demoOverview.sources.map(({ declarationId }) => declarationId)
  )
})

it("answers with a read that worked a minute ago", () => {
  const answer = answered(httpRecords, { complete: false })
  expect(answer).toMatchObject({ records: httpRecords, complete: false })
  expect(Date.now() - (answer.readAt ?? 0)).toBeGreaterThanOrEqual(60_000)
})
