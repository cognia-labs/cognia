/**
 * @jest-environment jsdom
 */

import {
  createAdapterInstance,
  getAdapterInstance,
  setAdapterInstanceOwner,
  type AdapterInstanceInput,
} from "@/lib/db/adapter-instances"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import requestSchemas from "@/protocol/companion-request-schemas.json"

import {
  adapterInstanceMutationSchema,
  instanceCreatePayload,
  LOCAL_ADAPTER_FIELDS,
  mutateAdapterInstanceOnHost,
  PORTABLE_ADAPTER_FIELDS,
  portableAdapterInstance,
  projectAdapterInstanceForDevice,
} from "./instance-transfer"

const mockKeyringDelete = jest.fn(async (_id: string, _credential: string) => undefined)
const mockKeyringGet = jest.fn(async (_id: string, credential: string) =>
  credential === "appId" ? "cli_host" : "secret_host"
)
jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsKeyringDelete: (id: string, credential: string) => mockKeyringDelete(id, credential),
  connectorsKeyringGet: (id: string, credential: string) => mockKeyringGet(id, credential),
}))

const mockResyncSurfaces = jest.fn(async (..._args: unknown[]) => ({
  synced: 1,
  errors: 0,
  skipped: 0,
}))
jest.mock("@/lib/connectors/adapters/lark/surface-sweep", () => ({
  resyncLarkChatSurfaces: (...args: unknown[]) => mockResyncSurfaces(...args),
}))

const mockRemoveDisabledSurfaces = jest.fn(async (..._args: unknown[]) => ({
  removed: 1,
  failed: 0,
}))
jest.mock("@/lib/connectors/adapters/lark/surface-removal", () => ({
  removeDisabledLarkSurfaces: (...args: unknown[]) => mockRemoveDisabledSurfaces(...args),
}))

const mockRemoveSlashCommands = jest.fn(async (..._args: unknown[]) => ({
  removed: ["new"],
  failed: [],
}))
jest.mock("@/lib/connectors/adapters/lark/slash-commands", () => ({
  removeLarkSlashCommands: (...args: unknown[]) => mockRemoveSlashCommands(...args),
}))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const OPERATION = "123e4567-e89b-42d3-a456-426614174000"
const OTHER_OPERATION = "123e4567-e89b-42d3-a456-426614174001"

function localRow(overrides: Partial<AdapterInstanceRow> = {}): AdapterInstanceRow {
  return {
    id: "cai_laptop",
    type: "telegram",
    displayName: "Family bot",
    enabled: true,
    transportMode: "longpoll",
    settings: { allowGroups: true },
    credentialsRef: { keyringService: "com.cognia.platforms", accounts: ["botToken"] },
    trigger: {
      rules: [{ kind: "private-default" }],
      blockers: [],
      storeUnmatchedInDraftMode: true,
    },
    defaultMode: "auto",
    mediaModelPolicy: "local_extract_only",
    publicUrl: "https://laptop.example",
    lastWhoamiAt: 5,
    implMetadata: { version: "x" } as never,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  } as AdapterInstanceRow
}

describe("portableAdapterInstance", () => {
  it("keeps explicit protection opt-out when moving the bot to another execution host", () => {
    expect(
      portableAdapterInstance({ ...localRow(), promptInjectionProtection: false })
        .promptInjectionProtection
    ).toBe(false)
  })
  it("sends configuration and leaves this machine's address and runtime state behind", () => {
    const portable = portableAdapterInstance(localRow())
    expect(portable).toMatchObject({
      type: "telegram",
      displayName: "Family bot",
      settings: { allowGroups: true },
      credentialsRef: { keyringService: "com.cognia.platforms", accounts: ["botToken"] },
    })
    expect(portable).not.toHaveProperty("publicUrl")
    expect(portable).not.toHaveProperty("lastWhoamiAt")
    expect(portable).not.toHaveProperty("implMetadata")
    expect(portable).not.toHaveProperty("id")
  })

  it("classifies every field exactly once", () => {
    const portable = new Set<string>(PORTABLE_ADAPTER_FIELDS)
    for (const field of LOCAL_ADAPTER_FIELDS) expect(portable.has(field)).toBe(false)
  })
})

describe("instanceCreatePayload", () => {
  const contract = (
    requestSchemas as unknown as {
      commands: Record<
        string,
        { properties: { instance: { properties: Record<string, unknown>; required: string[] } } }
      >
    }
  ).commands.adapter_instance_mutate.properties.instance

  it("creates with exactly what the wire contract admits, and configures the rest", () => {
    const { instance, remainder } = instanceCreatePayload(
      localRow({ muted: true, defaultModel: "deepseek-v4-flash" }),
      { enabled: false }
    )
    expect(Object.keys(instance).sort()).toEqual(Object.keys(contract.properties).sort())
    for (const field of contract.required) expect(instance).toHaveProperty(field)
    expect(instance).toMatchObject({ type: "telegram", enabled: false, transportMode: "longpoll" })
    expect(remainder).toEqual({
      mediaModelPolicy: "local_extract_only",
      muted: true,
      defaultModel: "deepseek-v4-flash",
    })
    // Runtime state and this machine's address go nowhere.
    expect(remainder).not.toHaveProperty("publicUrl")
    expect(remainder).not.toHaveProperty("lastWhoamiAt")
  })

  it("fills the open objects a sparse row leaves out, and has no remainder when there is none", () => {
    const sparse = localRow({
      mediaModelPolicy: undefined,
      settings: undefined,
      trigger: undefined,
    })
    const { instance, remainder } = instanceCreatePayload(sparse)
    expect(instance).toMatchObject({ settings: {}, trigger: {}, enabled: true })
    expect(remainder).toBeNull()
  })
})

describe("mutateAdapterInstanceOnHost", () => {
  const create = (overrides: Record<string, unknown> = {}) => ({
    operation: "create",
    operationId: OPERATION,
    id: "cai_laptop",
    instance: portableAdapterInstance(localRow()),
    sourceLabel: "Work laptop",
    adminLease: "lease-token",
    ...overrides,
  })

  it("creates the instance under the id it had, so keychain entries still address it", async () => {
    const created = await mutateAdapterInstanceOnHost(create())
    expect(created).toMatchObject({ id: "cai_laptop", type: "telegram", enabled: true })
    const row = await getAdapterInstance("cai_laptop")
    expect(row).toMatchObject({
      displayName: "Family bot",
      provenance: { kind: "migration", operationId: OPERATION, sourceLabel: "Work laptop" },
    })
    expect(row?.publicUrl).toBeUndefined()
  })

  it("answers a replay with the row it created, and refuses a different instance under that id", async () => {
    const first = await mutateAdapterInstanceOnHost(create())
    expect(await mutateAdapterInstanceOnHost(create())).toEqual(first)
    expect(await getDb().adapterInstances.count()).toBe(1)
    await expect(
      mutateAdapterInstanceOnHost(create({ operationId: OTHER_OPERATION }))
    ).rejects.toThrow(/adapter_instance_exists/)
  })

  it("refuses a connector type this host cannot build", async () => {
    await expect(
      mutateAdapterInstanceOnHost(
        create({ instance: { ...portableAdapterInstance(localRow()), type: "acme-chat" } })
      )
    ).rejects.toThrow(/adapter_type_unavailable: "acme-chat" is not a connector/)
    await expect(
      mutateAdapterInstanceOnHost(
        create({
          instance: {
            ...portableAdapterInstance(localRow()),
            type: "acme-chat",
            plugin: { pluginId: "acme", contributionId: "chat", pluginRelease: "1.0.0" },
          },
        })
      )
    ).rejects.toThrow(/plugin acme, which is not installed on this host/)
  })

  it("refuses a throttle that could never send, on create and on configure (D08)", async () => {
    const stuck = { outboundTuning: { rateCapacity: 0.5 } }
    await expect(
      mutateAdapterInstanceOnHost(
        create({ instance: { ...portableAdapterInstance(localRow()), ...stuck } })
      )
    ).rejects.toThrow(/rateCapacity/)
    await mutateAdapterInstanceOnHost(create())
    const configure = (patch: Record<string, unknown>) =>
      mutateAdapterInstanceOnHost({
        operation: "configure",
        operationId: OTHER_OPERATION,
        id: "cai_laptop",
        patch,
        adminLease: "lease-token",
      })
    await expect(configure(stuck)).rejects.toThrow(/rateCapacity/)
    const slow = { rateCapacity: 1, rateRefillPerSec: 0.05 }
    await configure({ outboundTuning: slow })
    expect((await getAdapterInstance("cai_laptop"))?.outboundTuning).toEqual(slow)
  })

  it("rejects a malformed or partial request before writing anything", async () => {
    await expect(
      mutateAdapterInstanceOnHost(create({ instance: { type: "telegram" } }))
    ).rejects.toThrow()
    await expect(mutateAdapterInstanceOnHost(create({ operationId: "nope" }))).rejects.toThrow()
    await expect(mutateAdapterInstanceOnHost({ ...create(), extra: 1 })).rejects.toThrow()
    expect(await getDb().adapterInstances.count()).toBe(0)
  })

  it("configures an instance this host runs, and leaves an audit breadcrumb", async () => {
    const row = await createAdapterInstance(
      portableAdapterInstance(localRow()) as unknown as AdapterInstanceInput
    )
    const configured = await mutateAdapterInstanceOnHost({
      operation: "configure",
      operationId: OPERATION,
      id: row.id,
      patch: { transportMode: "gateway", displayName: "Renamed", publicUrl: "https://x" },
    })
    expect(configured).toMatchObject({ transportMode: "gateway", displayName: "Renamed" })
    expect((await getAdapterInstance(row.id))?.publicUrl).toBeUndefined()
    const audit = await getDb().connectorAudit.where("adapterId").equals(row.id).toArray()
    expect(audit.at(-1)?.fields).toMatchObject({ source: "paired-device" })
  })

  it("removes a field the device cleared, which crosses the wire as null", async () => {
    const row = await createAdapterInstance({
      ...(portableAdapterInstance(localRow()) as unknown as AdapterInstanceInput),
      defaultAutonomy: "act",
      defaultTeamId: "squad-1",
    })
    const configured = await mutateAdapterInstanceOnHost({
      operation: "configure",
      operationId: OPERATION,
      id: row.id,
      patch: { defaultMode: "manual", defaultAutonomy: null, defaultTeamId: null },
    })
    expect(configured).toMatchObject({ defaultMode: "manual" })
    const stored = (await getAdapterInstance(row.id))!
    expect(stored).not.toHaveProperty("defaultAutonomy")
    expect(stored).not.toHaveProperty("defaultTeamId")
  })

  it("takes a paired device's decision about the time the connection was off", async () => {
    const row = await createAdapterInstance(
      portableAdapterInstance(localRow()) as unknown as AdapterInstanceInput
    )
    const configure = (patch: Record<string, unknown>) =>
      mutateAdapterInstanceOnHost({
        operation: "configure",
        operationId: OPERATION,
        id: row.id,
        patch,
      })
    await configure({ enabled: false })
    // The switch alone decides nothing, and neither does the field itself.
    await configure({ enabled: true, offPeriod: null })
    expect((await getAdapterInstance(row.id))?.offPeriod).toEqual({ until: expect.any(Number) })
    await configure({ enabled: true, backlog: "record" })
    const recorded = { recordUntil: expect.any(Number) }
    expect((await getAdapterInstance(row.id))?.offPeriod).toEqual(recorded)
    await configure({ enabled: false })
    await configure({ enabled: true, backlog: "continue" })
    expect((await getAdapterInstance(row.id))?.offPeriod).toEqual({
      ...recorded,
      continuedAt: expect.any(Number),
    })
    await expect(configure({ backlog: "drop" })).rejects.toThrow()
  })

  // ADR-0239: a paired device's edit of the recipient list, under its lease.
  it("configures the recipient list through its validated writer", async () => {
    const row = await createAdapterInstance(
      portableAdapterInstance(localRow()) as unknown as AdapterInstanceInput
    )
    const grant = {
      recipient: { kind: "person", channel: row.id, recipient: `person:${row.id}:u1` },
      addedAt: 1,
      addedBy: "local-user",
    }
    const configured = await mutateAdapterInstanceOnHost({
      operation: "configure",
      operationId: OPERATION,
      id: row.id,
      patch: { outboundRecipients: [grant] },
    })
    expect(configured).toMatchObject({ outboundRecipients: [grant] })
    const audit = await getDb().connectorAudit.where("adapterId").equals(row.id).toArray()
    expect(audit.at(-1)?.fields).toMatchObject({
      section: "outboundRecipients",
      source: "paired-device",
    })
    await expect(
      mutateAdapterInstanceOnHost({
        operation: "configure",
        operationId: OPERATION,
        id: row.id,
        patch: { outboundRecipients: [{ ...grant, addedBy: "agent" }] },
      })
    ).rejects.toThrow("Invalid outbound recipients")
  })

  it("refuses to configure a missing instance or a placeholder", async () => {
    await expect(
      mutateAdapterInstanceOnHost({
        operation: "configure",
        operationId: OPERATION,
        id: "cai_missing",
        patch: {},
      })
    ).rejects.toThrow(/adapter_instance_missing/)
    const row = await createAdapterInstance(
      portableAdapterInstance(localRow()) as unknown as AdapterInstanceInput
    )
    await setAdapterInstanceOwner(row.id, {
      kind: "remote-host",
      hostId: "mini",
      hostLabel: "Mac mini",
      remoteItemId: row.id,
      operationId: OPERATION,
      movedAt: 1,
    })
    await expect(
      mutateAdapterInstanceOnHost({
        operation: "configure",
        operationId: OPERATION,
        id: row.id,
        patch: { muted: true },
      })
    ).rejects.toThrow(/item_owned_elsewhere/)
  })
})

describe("removing a moved instance (take-back)", () => {
  it("deletes the row and its keychain entries, and answers a repeat as done", async () => {
    await mutateAdapterInstanceOnHost({
      operation: "create",
      operationId: OPERATION,
      id: "cai_laptop",
      instance: portableAdapterInstance(localRow()),
    })
    mockKeyringDelete.mockClear()
    const remove = { operation: "remove", operationId: OTHER_OPERATION, id: "cai_laptop" }
    await expect(mutateAdapterInstanceOnHost(remove)).resolves.toEqual({
      id: "cai_laptop",
      removed: true,
    })
    expect(await getAdapterInstance("cai_laptop")).toBeUndefined()
    expect(mockKeyringDelete).toHaveBeenCalledWith("cai_laptop", "botToken")
    await expect(mutateAdapterInstanceOnHost(remove)).resolves.toEqual({
      id: "cai_laptop",
      removed: true,
    })
  })
})

describe("Lark surface Host RPC operations (F09/F13)", () => {
  beforeEach(() => {
    mockResyncSurfaces.mockClear()
    mockRemoveDisabledSurfaces.mockClear()
    mockRemoveSlashCommands.mockClear()
  })

  it("lists and resyncs Lark chat surfaces on the Host and rejects non-lark adapters", async () => {
    const lark = await createAdapterInstance(
      portableAdapterInstance(localRow({ type: "lark" })) as unknown as AdapterInstanceInput
    )
    const tg = await createAdapterInstance(
      portableAdapterInstance(localRow({ type: "telegram" })) as unknown as AdapterInstanceInput
    )
    const { ensureChatSurface } = await import("@/lib/db/lark-chat-surfaces")
    await ensureChatSurface({
      adapterId: lark.id,
      chatId: "oc_host_1",
      surfaceType: "chat_tab",
      urlVersion: 1,
    })

    const listed = (await mutateAdapterInstanceOnHost({
      operation: "lark_surfaces_list",
      operationId: OPERATION,
      id: lark.id,
    })) as { id: string; surfaces: Array<{ chatId: string }> }
    expect(listed.id).toBe(lark.id)
    expect(listed.surfaces.map((s) => s.chatId)).toEqual(["oc_host_1"])

    const resynced = (await mutateAdapterInstanceOnHost({
      operation: "lark_surfaces_resync",
      operationId: OTHER_OPERATION,
      id: lark.id,
    })) as { id: string; counts: { synced: number }; surfaces: Array<{ chatId: string }> }
    expect(mockResyncSurfaces).toHaveBeenCalledWith(expect.objectContaining({ adapterId: lark.id }))
    expect(resynced.counts).toEqual({ synced: 1, errors: 0, skipped: 0 })
    expect(resynced.surfaces).toHaveLength(1)

    await expect(
      mutateAdapterInstanceOnHost({
        operation: "lark_surfaces_list",
        operationId: OPERATION,
        id: tg.id,
      })
    ).rejects.toThrow(/adapter_type_mismatch/)
  })

  it("triggers Host-side surface and native slash withdrawal when configure turns flags off", async () => {
    const lark = await createAdapterInstance(
      portableAdapterInstance(
        localRow({
          type: "lark",
          settings: {
            larkChatTab: true,
            larkNativeSlash: true,
            larkManagedSlashCommands: ["new", "status"],
            larkManagedSlashCommandIds: { new: "cmd_new", status: "cmd_status" },
          },
        })
      ) as unknown as AdapterInstanceInput
    )
    await mutateAdapterInstanceOnHost({
      operation: "configure",
      operationId: OPERATION,
      id: lark.id,
      patch: {
        settings: {
          larkChatTab: false,
          larkNativeSlash: false,
          larkManagedSlashCommands: ["new", "status"],
          larkManagedSlashCommandIds: { new: "cmd_new", status: "cmd_status" },
        },
      },
    })
    expect(mockRemoveDisabledSurfaces).toHaveBeenCalledWith(
      expect.objectContaining({ adapterId: lark.id })
    )
    expect(mockRemoveSlashCommands).toHaveBeenCalledWith(expect.any(Function), {
      managedNames: ["new", "status"],
      managedCommandIds: { new: "cmd_new", status: "cmd_status" },
    })
    const after = await getAdapterInstance(lark.id)
    expect(after?.settings?.larkManagedSlashCommands).toEqual([])
    expect(after?.settings?.larkManagedSlashCommandIds).toEqual({})
    expect(after?.settings?.larkSlashRevokePending).toBe(false)
  })

  it("keeps wire-contract operation parity and strict validation for vendor operations", async () => {
    const contractOperations = (
      requestSchemas as unknown as {
        commands: Record<string, { properties: { operation: { enum: string[] } } }>
      }
    ).commands.adapter_instance_mutate.properties.operation.enum
    const schemaOperations = adapterInstanceMutationSchema.options.map((option) =>
      String((option as { shape: { operation: { value: unknown } } }).shape.operation.value)
    )
    expect([...schemaOperations].sort()).toEqual([...contractOperations].sort())

    // Missing required `sessionId` or unexpected fields must fail before DB access.
    await expect(
      mutateAdapterInstanceOnHost({
        operation: "lark_web_sessions_revoke",
        operationId: OPERATION,
        id: "cai_any",
      })
    ).rejects.toThrow()
    await expect(
      mutateAdapterInstanceOnHost({
        operation: "lark_surfaces_list",
        operationId: OPERATION,
        id: "cai_any",
        unexpected: true,
      })
    ).rejects.toThrow()
  })

  it("lists, revokes, and prunes Lark web sessions on the Host (IM12)", async () => {
    const lark = await createAdapterInstance(
      portableAdapterInstance(localRow({ type: "lark" })) as unknown as AdapterInstanceInput
    )
    const { touchWebSession } = await import("@/lib/db/lark-entry")
    await touchWebSession({
      jtiHash: "ws_live",
      adapterId: lark.id,
      openIdHash: "ou_h1",
      tenantKey: "tk",
      appId: "cli",
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    })
    await touchWebSession({
      jtiHash: "ws_ancient",
      adapterId: lark.id,
      openIdHash: "ou_h2",
      tenantKey: "tk",
      appId: "cli",
      issuedAt: Date.now() - 50 * 86_400_000,
      expiresAt: Date.now() - 40 * 86_400_000,
    })

    const listed = (await mutateAdapterInstanceOnHost({
      operation: "lark_web_sessions_list",
      operationId: OPERATION,
      id: lark.id,
    })) as { sessions: Array<{ id: string; revokedAt?: number }> }
    expect(listed.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(["ws_live", "ws_ancient"])
    )

    const revoked = (await mutateAdapterInstanceOnHost({
      operation: "lark_web_sessions_revoke",
      operationId: OTHER_OPERATION,
      id: lark.id,
      sessionId: "ws_live",
    })) as { revoked: boolean; sessions: Array<{ id: string; revokedAt?: number }> }
    expect(revoked.revoked).toBe(true)
    expect(revoked.sessions.find((s) => s.id === "ws_live")?.revokedAt).toBeDefined()

    const pruned = (await mutateAdapterInstanceOnHost({
      operation: "lark_web_sessions_prune",
      operationId: OPERATION,
      id: lark.id,
    })) as { pruned: number; sessions: Array<{ id: string }> }
    expect(pruned.pruned).toBe(1)
    expect(pruned.sessions.map((s) => s.id)).toEqual(["ws_live"])
  })
})

describe("projectAdapterInstanceForDevice", () => {
  it("never includes a secret value or runtime state", () => {
    const projected = projectAdapterInstanceForDevice(localRow())
    expect(projected).toMatchObject({ id: "cai_laptop", createdAt: 1, updatedAt: 2 })
    expect(projected).not.toHaveProperty("lastWhoamiAt")
    expect(JSON.stringify(projected)).not.toContain("laptop.example")
  })
})
