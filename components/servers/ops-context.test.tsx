/** @jest-environment jsdom */

import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { Operation, ServerDetail, ServerSummary } from "@/lib/server-ops/client"
import type { DeploymentTarget } from "@/lib/server-ops/deployment-target"

// Every mock below is created INSIDE its factory: `jest.mock` is hoisted above
// the `const` declarations, so referencing an outer binding from a factory hits
// the temporal dead zone.
jest.mock("@/lib/server-ops/client", () => ({
  ...jest.requireActual("@/lib/server-ops/client"),
  OpsClient: jest.fn(),
  loadCachedServerList: jest.fn(() => []),
  saveCachedServerList: jest.fn(),
}))
jest.mock("@/lib/server-ops/transport", () => ({
  createOpsFetch: jest.fn(),
  createOpsEventStream: jest.fn(),
  opsTransportKind: jest.fn(),
  supportsLiveOperationEvents: jest.fn(),
}))
jest.mock("@/lib/credentials/keyring-store", () => {
  const store = { load: jest.fn(), save: jest.fn(), delete: jest.fn() }
  return { createKeyringStore: () => store }
})
jest.mock("@/lib/server-ops/operation-stream", () => ({
  ...jest.requireActual("@/lib/server-ops/operation-stream"),
  followOperationStream: jest.fn(),
  pollOperationUpdates: jest.fn(),
}))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (state: { unlockedAccountId: string | null }) => unknown) =>
    selector({ unlockedAccountId: "account-1" }),
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }))

import { toast } from "sonner"

import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { OpsClient, OpsError } from "@/lib/server-ops/client"
import { followOperationStream, pollOperationUpdates } from "@/lib/server-ops/operation-stream"
import {
  createOpsEventStream,
  createOpsFetch,
  opsTransportKind,
  supportsLiveOperationEvents,
} from "@/lib/server-ops/transport"

const OpsClientMock = OpsClient as unknown as jest.Mock
const tokenStore = createKeyringStore("server-ops-oidc") as unknown as {
  load: jest.Mock
  save: jest.Mock
  delete: jest.Mock
}
const followOperationStreamMock = followOperationStream as jest.Mock
const pollOperationUpdatesMock = pollOperationUpdates as jest.Mock

/** Sentinels: the provider must hand these to the client, not build its own. */
const opsFetch = jest.fn()
const eventStream = jest.fn()

const client = {
  capabilities: jest.fn(),
  listServers: jest.fn(),
  getServer: jest.fn(),
  createBackup: jest.fn(),
  preflight: jest.fn(),
  collectStatus: jest.fn(),
  collectLogs: jest.fn(),
  createAdminLease: jest.fn(),
  restore: jest.fn(),
  rollback: jest.fn(),
  rotateKey: jest.fn(),
  upgrade: jest.fn(),
  cancelOperation: jest.fn(),
  closeOperation: jest.fn(),
  listOperations: jest.fn(),
  listOperationEvents: jest.fn(),
  createEnrollmentToken: jest.fn(),
  validateTarget: jest.fn(),
  registerTarget: jest.fn(),
  deploy: jest.fn(),
  listBackups: jest.fn(),
  listLogs: jest.fn(),
}

import { loadCachedServerList, saveCachedServerList } from "@/lib/server-ops/client"
import { ServerOpsProvider, useServerOps } from "./ops-context"

const summary: ServerSummary = {
  id: "staging",
  label: "Staging",
  topology: "kubernetes",
  publicUrl: "https://server.example.com",
  health: "healthy",
  releaseDigest: null,
  releaseUnknown: false,
  lastSeenAt: null,
}
const detail: ServerDetail = {
  ...summary,
  targetRevision: 3,
  productionCertified: true,
  certificationIssues: [],
  capabilities: { snapshotProviders: [], secretProviders: [], tlsProviders: [] },
}
const operation: Operation = {
  id: "op-1",
  targetId: "staging",
  kind: "backup",
  state: "queued",
  request: {},
  result: null,
  error: null,
  createdBy: "operator",
  createdAt: "2026-08-19T10:00:00.000Z",
  updatedAt: "2026-08-19T10:00:00.000Z",
}

/** Only the images are read by `registerAndDeploy`; the client mocks take the rest. */
function deploymentTarget(agentBundle?: string): DeploymentTarget {
  return {
    metadata: { id: "staging", label: "Staging" },
    spec: {
      images: {
        server: "s",
        runner: "r",
        workspaceRuntime: "w",
        ...(agentBundle ? { agentBundle } : {}),
      },
    },
  } as unknown as DeploymentTarget
}

/** Renders the pieces of the context under test as plain, queryable DOM. */
function Probe() {
  const ops = useServerOps()
  return (
    <div>
      <span data-testid="connected">{String(ops.connected)}</span>
      <span data-testid="offline">{String(ops.offline)}</span>
      <span data-testid="updates">{ops.updates}</span>
      <span data-testid="health">{ops.servers[0]?.health}</span>
      <span data-testid="servers">{ops.servers.map((server) => server.id).join(",")}</span>
      <span data-testid="operations">{ops.operations.map((item) => item.id).join(",")}</span>
      <span data-testid="states">{ops.operations.map((item) => item.state).join(",")}</span>
      <span data-testid="revision">{ops.servers[0]?.targetRevision ?? ""}</span>
      <button onClick={() => void ops.backup("staging")}>backup</button>
      <button onClick={() => void ops.preflight("staging")}>preflight</button>
      <button onClick={() => void ops.collectStatus("staging", true)}>collect</button>
      <button onClick={() => void ops.rollback("staging")}>rollback</button>
      <button onClick={() => void ops.restore("staging", "rp-1", "object-store")}>restore</button>
      <button onClick={() => void ops.closeOperation("op-1")}>close</button>
      <button
        onClick={() =>
          void ops.upgrade("staging", {
            serverImage: "s",
            runnerImage: "r",
            workspaceRuntimeImage: "w",
          })
        }
      >
        upgrade
      </button>
      <button onClick={() => void ops.registerAndDeploy(deploymentTarget())}>deploy</button>
      <button
        onClick={() =>
          void ops.registerAndDeploy(
            deploymentTarget("ghcr.io/owner/cognia-agent-bundle@sha256:dd")
          )
        }
      >
        deploy with bundle
      </button>
      <button onClick={() => void ops.refresh()}>refresh</button>
      <button onClick={() => void ops.disconnect()}>disconnect</button>
    </div>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  localStorage.clear()
  OpsClientMock.mockImplementation(() => client)
  ;(createOpsFetch as jest.Mock).mockReturnValue(opsFetch)
  ;(createOpsEventStream as jest.Mock).mockReturnValue(eventStream)
  ;(opsTransportKind as jest.Mock).mockReturnValue("tauri")
  ;(supportsLiveOperationEvents as jest.Mock).mockReturnValue(true)
  tokenStore.load.mockResolvedValue("token")
  tokenStore.save.mockResolvedValue(undefined)
  tokenStore.delete.mockResolvedValue(undefined)
  client.capabilities.mockResolvedValue({
    topologies: {},
    objectStoreProtocols: [],
    requiresProviderCredentials: false,
  })
  client.listServers.mockResolvedValue([summary])
  client.getServer.mockResolvedValue(detail)
  client.listOperations.mockResolvedValue({ items: [], lastEventId: 50000 })
  client.listOperationEvents.mockResolvedValue([])
  client.createBackup.mockResolvedValue(operation)
  client.preflight.mockResolvedValue({
    ...operation,
    id: "op-preflight",
    kind: "preflight",
    createdAt: "2026-08-19T10:01:00.000Z",
  })
  client.collectStatus.mockResolvedValue({ ...operation, id: "op-status" })
  client.createAdminLease.mockResolvedValue({ token: "lease", expiresAt: "" })
  client.rollback.mockResolvedValue({ ...operation, id: "op-rollback" })
  client.restore.mockResolvedValue({ ...operation, id: "op-restore" })
  client.upgrade.mockResolvedValue({ ...operation, id: "op-upgrade" })
  client.validateTarget.mockResolvedValue(undefined)
  client.registerTarget.mockResolvedValue({ ...detail, targetRevision: 4 })
  client.deploy.mockResolvedValue({ ...operation, id: "op-deploy", kind: "deploy" })
  followOperationStreamMock.mockImplementation(async (_, options) => {
    await options.readSnapshot().catch(() => undefined)
  })
  pollOperationUpdatesMock.mockResolvedValue(undefined)
})

/** Seed a stored connection so the provider hydrates into a connected state. */
function seedConnection() {
  localStorage.setItem(
    "cognia.server-ops.connection.v1.account-1",
    JSON.stringify({ controllerUrl: "https://ops.example.com", profileId: "production" })
  )
}

async function renderConnected() {
  seedConnection()
  render(
    <ServerOpsProvider>
      <Probe />
    </ServerOpsProvider>
  )
  await waitFor(() => expect(screen.getByTestId("connected")).toHaveTextContent("true"))
}

it("builds the client on the platform transport rather than a renderer fetch", async () => {
  await renderConnected()

  // The whole reason the workspace was dead: the desktop WebView's CSP blocks a
  // renderer `fetch` to a user-supplied controller host.
  expect(OpsClientMock.mock.calls[0][0]).toMatchObject({
    baseUrl: "https://ops.example.com",
    fetchImpl: opsFetch,
    eventStream,
  })
})

it("does not report a connection whose keyring entry has been purged", async () => {
  tokenStore.load.mockResolvedValue(null)
  seedConnection()
  render(
    <ServerOpsProvider>
      <Probe />
    </ServerOpsProvider>
  )

  // A stored URL without its token would render a connected shell that fails
  // on its first request.
  await waitFor(() => expect(tokenStore.load).toHaveBeenCalled())
  expect(screen.getByTestId("connected")).toHaveTextContent("false")
})

it("drops a malformed stored connection instead of hydrating from it", async () => {
  localStorage.setItem("cognia.server-ops.connection.v1.account-1", "{not json")
  render(
    <ServerOpsProvider>
      <Probe />
    </ServerOpsProvider>
  )
  await waitFor(() =>
    expect(localStorage.getItem("cognia.server-ops.connection.v1.account-1")).toBeNull()
  )
})

it("loads every server's detail and caches the summaries for offline use", async () => {
  await renderConnected()
  await waitFor(() => expect(screen.getByTestId("servers")).toHaveTextContent("staging"))
  expect(saveCachedServerList).toHaveBeenCalledWith(localStorage, "account-1", "production", [
    summary,
  ])
})

it("falls back to the offline cache and says so when the controller is unreachable", async () => {
  client.listServers.mockRejectedValue(new Error("offline"))
  ;(loadCachedServerList as jest.Mock).mockReturnValue([summary])

  await renderConnected()
  await waitFor(() => expect(screen.getByTestId("offline")).toHaveTextContent("true"))
  expect(screen.getByTestId("servers")).toHaveTextContent("staging")
  // The cache holds summaries only, so nothing it cannot know is invented.
  expect(screen.getByTestId("revision")).toHaveTextContent("0")
  expect(screen.getByTestId("health")).toHaveTextContent("unknown")
})

it("follows the live stream where the shell can hold one open", async () => {
  await renderConnected()
  await waitFor(() => expect(followOperationStreamMock).toHaveBeenCalled())
  expect(pollOperationUpdatesMock).not.toHaveBeenCalled()
})

it("updates only fleet health when heartbeats expire, without fetching every detail", async () => {
  jest.useFakeTimers()
  try {
    await renderConnected()
    await waitFor(() => expect(screen.getByTestId("health")).toHaveTextContent("healthy"))
    client.listServers.mockResolvedValue([{ ...summary, health: "unavailable" }])
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20000)
    })
    expect(screen.getByTestId("health")).toHaveTextContent("unavailable")
    expect(client.getServer).toHaveBeenCalledTimes(1)
    expect(client.listOperations).toHaveBeenCalledTimes(1)
  } finally {
    jest.useRealTimers()
  }
})

it("polls instead of pretending to be live on a buffered transport", async () => {
  ;(supportsLiveOperationEvents as jest.Mock).mockReturnValue(false)
  ;(createOpsEventStream as jest.Mock).mockReturnValue(null)
  ;(opsTransportKind as jest.Mock).mockReturnValue("browser")
  await renderConnected()
  await waitFor(() => expect(pollOperationUpdatesMock).toHaveBeenCalled())
  expect(followOperationStreamMock).not.toHaveBeenCalled()
})

it("shows how updates arrive and refreshes a target whose work finished", async () => {
  await renderConnected()
  await waitFor(() => expect(followOperationStreamMock).toHaveBeenCalled())
  const options = followOperationStreamMock.mock.calls[0][1]
  await waitFor(() => expect(client.getServer).toHaveBeenCalledTimes(1))
  client.getServer.mockResolvedValue({ ...detail, targetRevision: 9 })

  await act(async () => {
    options.onState("live")
    options.onUpdate({ operations: [operation], finishedTargets: ["staging"] })
  })
  expect(screen.getByTestId("updates")).toHaveTextContent("live")
  expect(screen.getByTestId("operations")).toHaveTextContent("op-1")
  await waitFor(() => expect(screen.getByTestId("revision")).toHaveTextContent("9"))
  // The loops compare against what is on screen now, not when they started.
  expect(options.known().map(({ id }: Operation) => id)).toEqual(["op-1"])
})

it("hydrates the operation history from the controller, newest first", async () => {
  // Before `GET /v1/operations` existed, a reload emptied the rail and work
  // started on another device was invisible.
  client.listOperations.mockResolvedValue({
    items: [
      { ...operation, id: "op-old", createdAt: "2026-08-19T09:00:00.000Z" },
      { ...operation, id: "op-new", createdAt: "2026-08-19T11:00:00.000Z" },
    ],
    lastEventId: 50000,
  })
  await renderConnected()

  await waitFor(() => expect(screen.getByTestId("operations")).toHaveTextContent("op-new,op-old"))
})

it("keeps a live operation the history page has not caught up with", async () => {
  const user = userEvent.setup()
  client.listOperations.mockResolvedValue({ items: [], lastEventId: 50000 })
  await renderConnected()

  await user.click(screen.getByRole("button", { name: "backup" }))
  await waitFor(() => expect(screen.getByTestId("operations")).toHaveTextContent("op-1"))

  // A refresh whose history page predates the queue must not drop it.
  client.listOperations.mockResolvedValue({
    items: [{ ...operation, id: "op-old", createdAt: "2026-08-19T09:00:00.000Z" }],
    lastEventId: 50000,
  })
  await user.click(screen.getByRole("button", { name: "refresh" }))
  await waitFor(() => expect(screen.getByTestId("operations")).toHaveTextContent("op-old"))
  expect(screen.getByTestId("operations")).toHaveTextContent("op-1")
})

it("prefers the live copy of an operation over the history page's", async () => {
  const user = userEvent.setup()
  client.listOperations.mockResolvedValue({ items: [], lastEventId: 50000 })
  await renderConnected()

  await user.click(screen.getByRole("button", { name: "backup" }))
  await waitFor(() => expect(screen.getByTestId("states")).toHaveTextContent("queued"))

  // The stream reports a transition the moment it happens; a page fetched a
  // second earlier can only be staler.
  const before = client.listOperations.mock.calls.length
  client.listOperations.mockResolvedValue({
    items: [{ ...operation, state: "succeeded", updatedAt: "2026-08-19T09:59:59.000Z" }],
    lastEventId: 50000,
  })
  await user.click(screen.getByRole("button", { name: "refresh" }))
  await waitFor(() => expect(client.listOperations.mock.calls.length).toBeGreaterThan(before))
  expect(screen.getByTestId("states")).toHaveTextContent("queued")
})

it.each(["2026-08-19T10:00:01.000Z", "2026-08-19T10:00:00.000999Z"])(
  "reconciles a known operation when a refresh returns a newer version at %s",
  async (updatedAt) => {
    const user = userEvent.setup()
    await renderConnected()
    await user.click(screen.getByRole("button", { name: "backup" }))
    await waitFor(() => expect(screen.getByTestId("states")).toHaveTextContent("queued"))
    client.listOperations.mockResolvedValue({
      items: [{ ...operation, state: "succeeded", updatedAt }],
      lastEventId: 50000,
    })
    await user.click(screen.getByRole("button", { name: "refresh" }))
    await waitFor(() => expect(screen.getByTestId("states")).toHaveTextContent("succeeded"))
  }
)

it("still loads the fleet when the history page fails", async () => {
  // History is context, not the point of the screen — losing it must not make
  // the fleet look unreachable.
  client.listOperations.mockRejectedValue(new Error("gone"))
  await renderConnected()

  await waitFor(() => expect(screen.getByTestId("servers")).toHaveTextContent("staging"))
  expect(screen.getByTestId("offline")).toHaveTextContent("false")
})

it("records each queued operation, newest first", async () => {
  const user = userEvent.setup()
  await renderConnected()

  await user.click(screen.getByRole("button", { name: "backup" }))
  await waitFor(() => expect(screen.getByTestId("operations")).toHaveTextContent("op-1"))
  await user.click(screen.getByRole("button", { name: "preflight" }))
  await waitFor(() =>
    expect(screen.getByTestId("operations")).toHaveTextContent("op-preflight,op-1")
  )
})

it("passes the runtime-usage choice through to collect-status", async () => {
  const user = userEvent.setup()
  await renderConnected()

  await user.click(screen.getByRole("button", { name: "collect" }))
  await waitFor(() =>
    expect(client.collectStatus).toHaveBeenCalledWith("staging", expect.any(String), {
      includeRuntimeUsage: true,
    })
  )
})

it("takes a fresh admin lease for each protected operation", async () => {
  const user = userEvent.setup()
  await renderConnected()

  await user.click(screen.getByRole("button", { name: "rollback" }))
  await waitFor(() =>
    expect(client.createAdminLease).toHaveBeenCalledWith("staging", "rollback", expect.any(String))
  )
  // The lease is spent by the mutation, so it is requested at the moment of
  // use rather than held.
  expect(client.rollback).toHaveBeenCalledWith("staging", "lease", expect.any(String))

  await user.click(screen.getByRole("button", { name: "restore" }))
  await waitFor(() =>
    expect(client.createAdminLease).toHaveBeenLastCalledWith(
      "staging",
      "restore",
      expect.any(String)
    )
  )
  expect(client.restore).toHaveBeenCalledWith(
    "staging",
    "rp-1",
    "object-store",
    "lease",
    expect.any(String)
  )
})

it("closes an operation with an unknown result, or says why it cannot", async () => {
  const user = userEvent.setup()
  client.listOperations.mockResolvedValue({
    items: [{ ...operation, state: "reconciling" }],
    lastEventId: 50000,
  })
  await renderConnected()
  await waitFor(() => expect(screen.getByTestId("states")).toHaveTextContent("reconciling"))

  client.closeOperation.mockRejectedValueOnce(
    new OpsError("operation_not_reconciling", 409, "operation has a result")
  )
  await user.click(screen.getByRole("button", { name: "close" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("The operation could not be closed", {
      description: "This operation already has a result, so there is nothing to close.",
    })
  )

  client.closeOperation.mockResolvedValue({
    ...operation,
    state: "failed",
    updatedAt: "2026-08-19T10:05:00.000Z",
  })
  await user.click(screen.getByRole("button", { name: "close" }))
  await waitFor(() => expect(screen.getByTestId("states")).toHaveTextContent("failed"))
  expect(client.closeOperation).toHaveBeenLastCalledWith("op-1", expect.any(String))
})

it("upgrades at the revision the controller reported, not one the form guessed", async () => {
  const user = userEvent.setup()
  await renderConnected()
  await waitFor(() => expect(screen.getByTestId("revision")).toHaveTextContent("3"))

  await user.click(screen.getByRole("button", { name: "upgrade" }))
  await waitFor(() =>
    expect(client.upgrade).toHaveBeenCalledWith(
      "staging",
      {
        targetRevision: 3,
        release: {
          serverImage: "s",
          runnerImage: "r",
          workspaceRuntimeImage: "w",
          configRevision: "3",
        },
      },
      expect.any(String)
    )
  )
})

it("deploys the registered revision and carries the agent bundle only when the target has one", async () => {
  const user = userEvent.setup()
  await renderConnected()

  await user.click(screen.getByRole("button", { name: "deploy" }))
  await waitFor(() => expect(client.deploy).toHaveBeenCalledTimes(1))
  expect(client.deploy).toHaveBeenLastCalledWith(
    "staging",
    {
      targetRevision: 4,
      release: {
        serverImage: "s",
        runnerImage: "r",
        workspaceRuntimeImage: "w",
        configRevision: "4",
      },
    },
    expect.any(String)
  )
  expect(client.deploy.mock.calls[0][1].release).not.toHaveProperty("agentBundleImage")

  await user.click(screen.getByRole("button", { name: "deploy with bundle" }))
  await waitFor(() => expect(client.deploy).toHaveBeenCalledTimes(2))
  expect(client.deploy.mock.calls[1][1].release).toEqual({
    serverImage: "s",
    runnerImage: "r",
    workspaceRuntimeImage: "w",
    agentBundleImage: "ghcr.io/owner/cognia-agent-bundle@sha256:dd",
    configRevision: "4",
  })
})

it("clears the keyring entry and every cached view on disconnect", async () => {
  const user = userEvent.setup()
  await renderConnected()
  await waitFor(() => expect(screen.getByTestId("servers")).toHaveTextContent("staging"))

  await user.click(screen.getByRole("button", { name: "disconnect" }))

  // `disconnect` awaits the keyring delete before clearing state, so the
  // teardown lands a tick after the click resolves.
  await waitFor(() => expect(screen.getByTestId("connected")).toHaveTextContent("false"))
  expect(tokenStore.delete).toHaveBeenCalledWith("account-1:production:access-token")
  expect(localStorage.getItem("cognia.server-ops.connection.v1.account-1")).toBeNull()
  await waitFor(() => expect(screen.getByTestId("servers")).toBeEmptyDOMElement())
})

it.each(["resolve", "reject"] as const)(
  "does not restore fleet state when an old refresh %ss after disconnect",
  async (outcome) => {
    const user = userEvent.setup()
    await renderConnected()
    await waitFor(() => expect(screen.getByTestId("servers")).toHaveTextContent("staging"))
    let resolve!: (value: ServerSummary[]) => void
    let reject!: (reason: Error) => void
    const pending = new Promise<ServerSummary[]>((yes, no) => {
      resolve = yes
      reject = no
    })
    client.listServers.mockReturnValue(pending)
    ;(loadCachedServerList as jest.Mock).mockReturnValue([summary])
    await user.click(screen.getByRole("button", { name: "refresh" }))
    await user.click(screen.getByRole("button", { name: "disconnect" }))
    await waitFor(() => expect(screen.getByTestId("connected")).toHaveTextContent("false"))
    ;(saveCachedServerList as jest.Mock).mockClear()
    await act(async () => {
      if (outcome === "resolve") resolve([summary])
      else reject(new Error("old connection failed"))
      await pending.catch(() => {})
    })
    expect(screen.getByTestId("servers")).toBeEmptyDOMElement()
    expect(screen.getByTestId("operations")).toBeEmptyDOMElement()
    expect(screen.getByTestId("offline")).toHaveTextContent("false")
    expect(saveCachedServerList).not.toHaveBeenCalled()
  }
)
