/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { RecoveryPoint, ServerDetail } from "@/lib/server-ops/client"

// The shared detail view is real here: this is the dialog a phone shows.
jest.mock("@/components/servers/ops-context", () => ({
  useServerOps: () => ({
    connection: null,
    servers: [],
    operations: [],
    updates: "live",
    loading: false,
    refresh: jest.fn(),
  }),
}))
jest.mock("@/components/servers/operation-inspector", () => ({
  SelectedOperationInspector: () => null,
}))

import { ServerDetailMobileBody } from "./server-detail-mobile-body"

const SERVER: ServerDetail = {
  id: "staging",
  label: "Staging",
  topology: "compose",
  publicUrl: "https://server.example.com",
  health: "healthy",
  releaseDigest: null,
  releaseUnknown: false,
  lastSeenAt: null,
  targetRevision: 1,
  productionCertified: true,
  certificationIssues: [],
  capabilities: { snapshotProviders: [], secretProviders: [], tlsProviders: [] },
}

function renderBody(kind: RecoveryPoint["kind"]) {
  const onRestore = jest.fn()
  const action = jest.fn()
  render(
    <ServerDetailMobileBody
      server={SERVER}
      backups={[
        {
          id: "rp-1",
          serverId: "staging",
          createdAt: "2026-08-19T09:00:00.000Z",
          kind,
          manifestSha256: "a".repeat(64),
          sizeBytes: 1,
          verified: true,
        },
      ]}
      logs={[]}
      loadingDetail={false}
      actions={{
        onBackup: action,
        onPreflight: action,
        onCollectStatus: action,
        onCollectLogs: action,
        onRestore,
        onRollback: action,
        onRotateKey: action,
        onUpgrade: action,
      }}
    />
  )
  return onRestore
}

it("restores the object store copy a phone user chose", async () => {
  const user = userEvent.setup()
  const onRestore = renderBody("object-store")
  await user.click(screen.getByRole("button", { name: "Restore" }))
  expect(screen.getByRole("radio", { name: "Local copy (default)" })).toBeChecked()
  await user.click(screen.getByRole("radio", { name: "Object store copy" }))
  await user.click(screen.getByRole("button", { name: "Request admin lease and continue" }))
  expect(onRestore).toHaveBeenCalledWith("rp-1", "object-store")
})

it("shows no choice for a recovery point with one copy", async () => {
  const user = userEvent.setup()
  const onRestore = renderBody("snapshot")
  await user.click(screen.getByRole("button", { name: "Restore" }))
  expect(screen.queryByRole("radio")).not.toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Request admin lease and continue" }))
  expect(onRestore).toHaveBeenCalledWith("rp-1", "local")
})
