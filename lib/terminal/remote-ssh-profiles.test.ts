import {
  deleteRemoteHostSshProfile,
  hostRecordToSshProfile,
  hostScopedSshProfileId,
  listRemoteHostSshProfiles,
  upsertRemoteHostSshProfile,
} from "./remote-ssh-profiles"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

const mockCall = jest.fn()
const mockDestroy = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  useRemoteHostStore.setState({
    activeHostId: null,
    hosts: [
      {
        id: "host-corp",
        label: "Corp Headless",
        config: {
          baseUrl: "https://corp.example:27890",
          serverVersion: "1.0.0",
          deviceId: "dev-1",
          deviceKeyThumbprint: "tp",
          devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "k" },
        },
        credentialRef: "remote-host:host-corp",
        addedAt: 1,
        connectionState: "ready",
      },
    ],
  })
})

afterEach(() => {
  useRemoteHostStore.setState({ hosts: [], activeHostId: null })
})

describe("remote Host SSH profiles (D1.4)", () => {
  it("namespaces Host profile ids to prevent collisions with desktop ssh-N ids", () => {
    expect(hostScopedSshProfileId("host-corp", "ssh-1")).toBe("host:host-corp:ssh-1")
    expect(hostScopedSshProfileId("host-corp", "host:host-corp:ssh-1")).toBe("host:host-corp:ssh-1")
    const mapped = hostRecordToSshProfile("host-corp", {
      id: "host:host-corp:db",
      name: "Intranet DB",
      host: "10.0.5.12",
      port: 22,
      username: "ops",
      authMethod: "agent",
    })
    expect(mapped.hostScope).toBe("host-corp")
    expect(mapped.id).toBe("host:host-corp:db")
  })

  it("lists, upserts with host.admin lease, and deletes profiles on a remote Host", async () => {
    const createTransport = () => ({
      call: mockCall,
      subscribe: () => () => undefined,
      destroy: mockDestroy,
    })

    mockCall.mockResolvedValueOnce([
      {
        id: "host:host-corp:db",
        name: "DB",
        host: "10.0.5.12",
        port: 22,
        username: "ops",
        authMethod: "agent",
      },
    ])
    const list = await listRemoteHostSshProfiles("host-corp", { createTransport })
    expect(list).toHaveLength(1)
    expect(mockCall).toHaveBeenCalledWith("ssh_host_profiles_list", {})

    mockCall.mockResolvedValueOnce({
      id: "host:host-corp:db",
      name: "DB",
      host: "10.0.5.12",
      port: 22,
      username: "ops",
      authMethod: "agent",
      updatedAt: 123,
    })
    await upsertRemoteHostSshProfile(
      "host-corp",
      {
        id: "host:host-corp:db",
        name: "DB",
        host: "10.0.5.12",
        port: 22,
        username: "ops",
        authMethod: "agent",
      },
      { createTransport }
    )
    expect(mockCall).toHaveBeenCalledWith("ssh_host_profiles_upsert", {
      profile: expect.objectContaining({ id: "host:host-corp:db" }),
    })

    mockCall.mockResolvedValueOnce({ removed: true })
    await expect(
      deleteRemoteHostSshProfile("host-corp", "host:host-corp:db", { createTransport })
    ).resolves.toBe(true)
    expect(mockCall).toHaveBeenCalledWith("ssh_host_profiles_delete", {
      id: "host:host-corp:db",
    })
    expect(mockDestroy).toHaveBeenCalledTimes(3)
  })
})
