/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"

const catalog = jest.fn()
jest.mock("@/lib/project-environment/environment-client", () => ({
  ...jest.requireActual("@/lib/project-environment/environment-client"),
  fetchEnvironmentCatalog: () => catalog(),
}))

import { __enableDbRuntimeForTesting, __resetDbForTesting, getDb } from "@/lib/db/schema"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"
import { useProjectStore } from "@/stores/project/project-store"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

import { useChatSandboxState } from "./use-chat-sandbox-state"

const session: ChatSession = {
  id: "s1",
  title: "x",
  projectId: "p1",
  createdAt: 0,
  updatedAt: 0,
}

const pairWith = (platform: string) =>
  setRuntimeSnapshot({
    target: { id: "c1", kind: "companion", platform: "web" },
    host: { compatible: true, platform, operations: [] },
  } as never)
const drive = (platform: string) =>
  useRemoteHostStore.setState({
    activeHostId: "h1",
    hosts: [{ id: "h1", featureManifest: { platform } }] as never,
  })
const project = () => getDb().projects.put({ id: "p1", defaultEnvironmentId: "env-1" } as never)
const environment = async (hostProcess: boolean) => {
  await project()
  await getDb().projectEnvironments.put({
    id: "env-1",
    projectId: "p1",
    name: "Tools",
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    ...(hostProcess ? { runtime: { ...FOLLOWS_HOST, target: { kind: "process" as const } } } : {}),
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  })
}
const show = (chat: ChatSession | null = session) =>
  renderHook(() => useChatSandboxState(chat, null)).result

let disableDbRuntime: () => void
beforeEach(() => {
  catalog.mockReset().mockResolvedValue({ multiTenant: false })
  disableDbRuntime = __enableDbRuntimeForTesting()
  __resetDbForTesting()
  useProjectStore.setState({ projects: [], activeProjectId: "p1" })
})
afterEach(async () => {
  __resetRuntimeSnapshotForTesting()
  useRemoteHostStore.setState({ activeHostId: null, hosts: [] })
  useProjectStore.setState({ projects: [], activeProjectId: null })
  await getDb().delete()
  __resetDbForTesting()
  disableDbRuntime()
})

it("follows the settings on this machine and on a paired desktop", () => {
  expect(show().current).toEqual({ state: "off", decidedByHost: false })
  act(() => pairWith("tauri"))
  expect(show().current).toEqual({ state: "off", decidedByHost: false })
})

it("shows the container of a paired always-on Host, and its process when that is set", async () => {
  await environment(false)
  act(() => pairWith("headless"))
  const result = show()
  expect(result.current).toEqual({ state: "container", decidedByHost: true })
  await act(() => environment(true))
  await waitFor(() => expect(result.current).toEqual({ state: "off", decidedByHost: false }))
})

it("does not call a Host process unsandboxed where the Host keeps it in a container, or cannot say", async () => {
  await environment(true)
  catalog.mockResolvedValue({ multiTenant: true })
  act(() => pairWith("headless"))
  const shared = show()
  await waitFor(() => expect(catalog).toHaveBeenCalled())
  expect(shared.current).toEqual({ state: "container", decidedByHost: true })

  catalog.mockRejectedValue(new Error("offline"))
  const unknown = show()
  await waitFor(() => expect(unknown.current).toEqual({ state: "host", decidedByHost: true }))
})

it("answers for the next chat of the active project on the welcome", async () => {
  await environment(true)
  act(() => pairWith("headless"))
  const result = show(null)
  await waitFor(() => expect(result.current.state).toBe("off"))
})

it("says when the Host follows a setting this device does not have", async () => {
  await project()
  act(() => pairWith("headless"))
  const result = show()
  await waitFor(() => expect(result.current).toEqual({ state: "host", decidedByHost: true }))
})

it("covers a desktop that drives an always-on Host, but not its chats bound elsewhere", async () => {
  await environment(false)
  act(() => drive("headless"))
  expect(show().current.state).toBe("container")
  const bound = (origin: object) =>
    ({ ...session, hostBinding: { origin, workspaceRoot: "/w" } }) as unknown as ChatSession
  expect(show(bound({ kind: "local" })).current.state).toBe("off")
  expect(show(bound({ kind: "remote", hostId: "h1" })).current.state).toBe("container")
})
