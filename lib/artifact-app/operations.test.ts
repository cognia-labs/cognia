/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import type { ArtifactRow } from "@/lib/db/artifact-types"
import { listPublications } from "@/lib/artifacts/publications"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import {
  readAppDataEntries,
  createAppDataBackend,
  captureDatabaseScope,
  readSnapshot,
} from "./data"
import {
  getInstall,
  installedArtifactIds,
  refreshInstalls,
  resetInstallTrackingForTests,
} from "./installs"
import { forgetAllRunningWindows, recordRunningWindow } from "./leases"
import { desktopArtifactAppNative, type ArtifactAppNative } from "./native"
import {
  ArtifactAppError,
  completeInstall,
  disableApp,
  importAppData,
  installArtifactApp,
  normalizeDisplayName,
  publishToApp,
  recordRuntimeReady,
  rollbackApp,
  uninstallApp,
} from "./operations"

const localHostScope = { accountId: "acct_a", targetId: "local-host", routingGeneration: 1 }
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  getActiveRuntimeTargetContext: jest.fn(() => localHostScope),
  LOCAL_HOST_TARGET_ID: "local-host",
}))
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
// Model a client built with the contract running against an older desktop.
// Its runtime refusal still has to leave a removable installation record.
jest.mock("@/lib/tauri/command-descriptors", () => ({
  ...jest.requireActual("@/lib/tauri/command-descriptors"),
  isLocalOnlyCommand: () => true,
}))
jest.mock("@tauri-apps/api/core", () => ({
  ...jest.requireActual("@tauri-apps/api/core"),
  invoke: jest.fn(),
}))
jest.mock("@tauri-apps/api/window", () => ({
  ...jest.requireActual("@tauri-apps/api/window"),
  getCurrentWindow: jest.fn(() => ({ label: "main" })),
}))
import { invoke } from "@tauri-apps/api/core"

function fakeNative(): ArtifactAppNative & { calls: string[]; failCreate: boolean } {
  const native = {
    calls: [] as string[],
    failCreate: false,
    async createEntry(input: { installId: string; operationGeneration: number }) {
      native.calls.push(`create:${input.installId}:${input.operationGeneration}`)
      if (native.failCreate) throw new Error("disk full")
    },
    async removeEntry(installId: string, generation: number) {
      native.calls.push(`remove:${installId}:${generation}`)
    },
    async entryStatus() {
      return { known: true, present: true, launchable: true }
    },
    async closeWindow(installId: string) {
      native.calls.push(`close:${installId}`)
    },
  }
  return native
}

const icon = { kind: "tile" as const, glyph: "T", background: "#336699" }
let ids = 0
const deps = (native = fakeNative()) => ({
  native,
  renderIcon: async () => new Uint8Array([137, 80, 78, 71]),
  now: () => 1000,
  newId: () => `id-${++ids}`,
})

async function source(content: string, version: number): Promise<void> {
  const row: ArtifactRow = {
    id: "a1",
    sessionId: "s1",
    projectId: "p1",
    messageId: "m1",
    type: "html",
    title: "Todos",
    content,
    version,
    createdAt: 1,
    updatedAt: 1,
  }
  await getDb().artifacts.put(row)
}

/** Write a key the way an app window does. */
async function appWrite(publicationId: string, key: string, value: unknown) {
  const backend = createAppDataBackend({
    artifactId: "a1",
    publicationId,
    ...captureDatabaseScope(),
  })
  const answer = await backend.handle({
    requestId: `w${++ids}`,
    method: "storage.set",
    params: { key, value: value as never },
  })
  backend.dispose()
  return answer
}

beforeEach(async () => {
  const db = getDb()
  await Promise.all([
    db.artifacts.clear(),
    db.artifactPublications.clear(),
    db.artifactAppInstalls.clear(),
    db.artifactAppData.clear(),
    db.artifactAppDataSnapshots.clear(),
  ])
  resetInstallTrackingForTests()
  forgetAllRunningWindows()
  ;(getActiveRuntimeTargetContext as jest.Mock).mockReturnValue(localHostScope)
  useArtifactStore.setState({ artifacts: {} })
}, 30_000)

describe("normalizeDisplayName", () => {
  it("keeps one clean line an OS entry can carry", () => {
    expect(normalizeDisplayName("  My  Todos\n")).toBe("My Todos")
    expect(normalizeDisplayName('a/b\\c:d*e?"f<g>h|i')).toBe("abcdefghi")
    expect([...normalizeDisplayName("待".repeat(100))]).toHaveLength(64)
  })

  it("refuses a name with nothing left", async () => {
    await source("<p>v1</p>", 1)
    await expect(
      installArtifactApp(
        { artifactId: "a1", expectedSourceVersion: 1, displayName: " /:* ", icon },
        deps()
      )
    ).rejects.toMatchObject({ code: "invalid_name" })
  })
})

describe("installArtifactApp", () => {
  it("publishes, records the Install and creates the OS entry", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    const install = await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "Todos", icon },
      deps(native)
    )
    expect(install).toMatchObject({ artifactId: "a1", state: "installed", operationGeneration: 1 })
    expect(native.calls).toEqual([`create:${install.installId}:1`])
    expect(await listPublications("a1")).toHaveLength(1)
    expect(installedArtifactIds()).toEqual(new Set(["a1"]))
  })

  it("refuses outside the standalone target and refuses a second install", async () => {
    await source("<p>v1</p>", 1)
    ;(getActiveRuntimeTargetContext as jest.Mock).mockReturnValueOnce({
      ...localHostScope,
      targetId: "desktop-studio",
    })
    await expect(
      installArtifactApp(
        { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
        deps()
      )
    ).rejects.toMatchObject({ code: "not_standalone" })
    await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
      deps()
    )
    await expect(
      installArtifactApp(
        { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
        deps()
      )
    ).rejects.toMatchObject({ code: "already_installed" })
  })

  it("leaves a failed entry installing, and completes it on retry", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    native.failCreate = true
    await expect(
      installArtifactApp(
        { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
        deps(native)
      )
    ).rejects.toBeInstanceOf(ArtifactAppError)
    const [pending] = await getDb().artifactAppInstalls.toArray()
    expect(pending.state).toBe("installing")
    // The source is protected while it is half-installed.
    expect(installedArtifactIds()).toEqual(new Set(["a1"]))
    native.failCreate = false
    await expect(completeInstall(pending.installId, deps(native))).resolves.toMatchObject({
      state: "installed",
    })
  })
})

describe("publish, ready and rollback", () => {
  async function installed() {
    await source("<p>v1</p>", 1)
    return installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "Todos", icon },
      deps()
    )
  }

  it("switches the pointer and keeps only a publication that ran as the fallback", async () => {
    const first = await installed()
    await source("<p>v2</p>", 2)
    const { install: second } = await publishToApp(
      { artifactId: "a1", expectedSourceVersion: 2 },
      deps()
    )
    // v1 never reached ready, so it is no way back.
    expect(second.fallbackPublicationId).toBeUndefined()
    expect((await listPublications("a1")).map((p) => p.publicationId)).toEqual([
      second.publicationId,
    ])

    await recordRuntimeReady(first.installId, second.publicationId)
    await source("<p>v3</p>", 3)
    const { install: third } = await publishToApp(
      { artifactId: "a1", expectedSourceVersion: 3 },
      deps()
    )
    expect(third.fallbackPublicationId).toBe(second.publicationId)
    expect(new Set((await listPublications("a1")).map((p) => p.publicationId))).toEqual(
      new Set([second.publicationId, third.publicationId])
    )
  })

  it("keeps a publication an open window still runs", async () => {
    const install = await installed()
    recordRunningWindow(install.installId, "a1", install.publicationId)
    await source("<p>v2</p>", 2)
    await publishToApp({ artifactId: "a1", expectedSourceVersion: 2 }, deps())
    expect((await listPublications("a1")).map((p) => p.publicationId)).toContain(
      install.publicationId
    )
  })

  it("ignores ready from a window whose publication the pointer has left", async () => {
    const install = await installed()
    await source("<p>v2</p>", 2)
    await publishToApp({ artifactId: "a1", expectedSourceVersion: 2 }, deps())
    await recordRuntimeReady(install.installId, install.publicationId)
    expect((await getInstall(install.installId))?.readyPublicationId).toBeUndefined()
  })

  it("rolls back code and data as they were before the switch, and undoes a rollback", async () => {
    const install = await installed()
    const v1 = install.publicationId
    await recordRuntimeReady(install.installId, v1)
    await appWrite(v1, "todos", ["a"])
    await source("<p>v2</p>", 2)
    const { install: onV2 } = await publishToApp(
      { artifactId: "a1", expectedSourceVersion: 2 },
      deps()
    )
    const v2 = onV2.publicationId
    await recordRuntimeReady(install.installId, v2)
    // v2's first write snapshots the data as v1 left it.
    await appWrite(v2, "todos", { items: ["a"], version: 2 })
    expect((await readSnapshot("a1", v2))?.entries).toEqual([["todos", ["a"]]])

    const back = await rollbackApp(install.installId, { withData: true })
    expect(back).toMatchObject({ publicationId: v1, fallbackPublicationId: v2 })
    expect(await readAppDataEntries("a1")).toEqual([["todos", ["a"]]])
    // Undo: forward with data brings v2's data back.
    const forward = await rollbackApp(install.installId, { withData: true })
    expect(forward).toMatchObject({ publicationId: v2, fallbackPublicationId: v1 })
    expect(await readAppDataEntries("a1")).toEqual([["todos", { items: ["a"], version: 2 }]])
  })

  it("keeps the data on a code-only rollback, and a later rollback restores it as of that switch", async () => {
    const install = await installed()
    const v1 = install.publicationId
    await recordRuntimeReady(install.installId, v1)
    await source("<p>v2</p>", 2)
    await publishToApp({ artifactId: "a1", expectedSourceVersion: 2 }, deps())
    const { publicationId: v2 } = (await getInstall(install.installId))!
    await recordRuntimeReady(install.installId, v2)
    await appWrite(v2, "todos", { items: ["a"] })

    const codeOnly = await rollbackApp(install.installId, { withData: false })
    expect(codeOnly).toMatchObject({ publicationId: v1, fallbackPublicationId: v2 })
    expect(await readAppDataEntries("a1")).toEqual([["todos", { items: ["a"] }]])
    await appWrite(v1, "todos", ["b"])
    // Forward with data: back to the data as it was when v1 took over.
    await rollbackApp(install.installId, { withData: true })
    expect(await readAppDataEntries("a1")).toEqual([["todos", { items: ["a"] }]])
  })

  it("refuses a rollback with nowhere to go", async () => {
    const install = await installed()
    await expect(rollbackApp(install.installId, { withData: false })).rejects.toMatchObject({
      code: "no_fallback",
    })
  })
})

describe("disable and uninstall", () => {
  it("disables without touching data, and a republish re-enables", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    const install = await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
      deps(native)
    )
    await disableApp(install.installId, { native })
    expect((await getInstall(install.installId))?.state).toBe("disabled")
    expect(native.calls).toContain(`close:${install.installId}`)
    await source("<p>v2</p>", 2)
    const { install: back } = await publishToApp(
      { artifactId: "a1", expectedSourceVersion: 2 },
      deps()
    )
    expect(back.state).toBe("installed")
  })

  it("removes the entry, data, snapshots and Install, and keeps the source and its publication", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    const install = await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
      deps(native)
    )
    await appWrite(install.publicationId, "k", 1)
    await uninstallApp(install.installId, { native })
    expect(native.calls.slice(-2)).toEqual([
      `close:${install.installId}`,
      `remove:${install.installId}:2`,
    ])
    expect(await getInstall(install.installId)).toBeUndefined()
    expect(await readAppDataEntries("a1")).toEqual([])
    expect(await getDb().artifactAppDataSnapshots.count()).toBe(0)
    expect(await getDb().artifacts.get("a1")).toBeDefined()
    expect(await listPublications("a1")).toHaveLength(1)
    await refreshInstalls()
    expect(installedArtifactIds()).toEqual(new Set())
  })

  it("stays removing when the entry cannot be removed, and resumes on the next try", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    const install = await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
      deps(native)
    )
    const failing = { ...native, removeEntry: jest.fn().mockRejectedValueOnce(new Error("busy")) }
    await expect(uninstallApp(install.installId, { native: failing })).rejects.toThrow("busy")
    expect((await getInstall(install.installId))?.state).toBe("removing")
    // A removing app still protects its source and does not accept writes.
    expect(installedArtifactIds()).toEqual(new Set(["a1"]))
    await expect(appWrite(install.publicationId, "k", 1)).resolves.toMatchObject({
      ok: false,
      error: { code: "scope_revoked" },
    })
    await uninstallApp(install.installId, { native })
    expect(await getInstall(install.installId)).toBeUndefined()
  })
})

// Rule 7: no desktop build registers the native commands yet (`flag.ts`), so
// an Install an earlier build left `installing` must still uninstall there.
describe("on a desktop build without the native side", () => {
  const invokeMock = invoke as jest.Mock
  afterEach(() => invokeMock.mockReset())

  async function halfMadeInstall(): Promise<string> {
    await source("<p>v1</p>", 1)
    // A debug build's answer to a command it does not register.
    invokeMock.mockImplementation((command: string) =>
      Promise.reject(`${command} not allowed. Command not found`)
    )
    await expect(
      installArtifactApp(
        { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
        { ...deps(), native: desktopArtifactAppNative }
      )
    ).rejects.toMatchObject({ code: "entry_failed" })
    const [install] = await getDb().artifactAppInstalls.toArray()
    expect(install.state).toBe("installing")
    return install.installId
  }

  it("uninstalls a half-made Install and removes its record", async () => {
    const installId = await halfMadeInstall()
    // A release build's answer, from the main window.
    invokeMock.mockImplementation((command: string) =>
      Promise.reject(`Command ${command} not allowed by ACL`)
    )
    await uninstallApp(installId, { native: desktopArtifactAppNative })
    expect(await getInstall(installId)).toBeUndefined()
    expect(invokeMock.mock.calls.map((call) => call[0])).toEqual([
      "artifact_app_entry_create",
      "artifact_app_window_close",
      "artifact_app_entry_remove",
    ])
    await refreshInstalls()
    expect(installedArtifactIds()).toEqual(new Set())
  })

  it("surfaces any other failure and keeps the Install removing", async () => {
    const installId = await halfMadeInstall()
    invokeMock.mockImplementation((command: string) =>
      command === "artifact_app_entry_remove"
        ? Promise.reject("entry is locked by another process")
        : Promise.reject(`Command ${command} not found`)
    )
    await expect(uninstallApp(installId, { native: desktopArtifactAppNative })).rejects.toBe(
      "entry is locked by another process"
    )
    expect((await getInstall(installId))?.state).toBe("removing")
  })
})

describe("importAppData", () => {
  it("closes the open window, then replaces the data", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    const install = await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
      deps(native)
    )
    await appWrite(install.publicationId, "old", 1)
    await importAppData(install.installId, [["todos", ["imported"]]], { native })
    expect(native.calls).toContain(`close:${install.installId}`)
    expect(await readAppDataEntries("a1")).toEqual([["todos", ["imported"]]])
  })

  it("refuses an app that is being removed", async () => {
    await source("<p>v1</p>", 1)
    const native = fakeNative()
    const install = await installArtifactApp(
      { artifactId: "a1", expectedSourceVersion: 1, displayName: "T", icon },
      deps(native)
    )
    const failing = { ...native, removeEntry: jest.fn().mockRejectedValueOnce(new Error("busy")) }
    await expect(uninstallApp(install.installId, { native: failing })).rejects.toThrow()
    await expect(importAppData(install.installId, [], { native })).rejects.toMatchObject({
      code: "busy",
    })
  })
})
