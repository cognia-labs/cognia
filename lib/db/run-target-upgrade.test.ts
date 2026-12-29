import "fake-indexeddb/auto"
import Dexie from "dexie"

import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import { runtimeSelectionProblems } from "@/lib/project-environment/runtime-selection"
import { createEncryptedContentMiddleware } from "./encrypted-content-middleware"
import { withRunTarget } from "./run-target-upgrade"
import { CogniaDB, CURRENT_SCHEMA } from "./schema"

const headless = jest.fn(() => false)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headless(),
}))

const NAME = "cognia-account-run-target-test"
const auto = { kind: "auto" }
const local = { kind: "local" }
const cloud = { kind: "provider", providerId: "cloud" }
const process = { kind: "process" }

type Row = Record<string, unknown>

describe("withRunTarget", () => {
  // Every combination a row could hold, and where its work really ran.
  it.each([
    // [target, localContainer, hostProcess, on a desktop, on an always-on Host]
    [undefined, false, false, auto, auto],
    [undefined, false, true, auto, process],
    [undefined, true, false, local, local],
    [undefined, true, true, local, process],
    [auto, false, false, auto, auto],
    [auto, false, true, auto, process],
    [auto, true, false, local, local],
    [auto, true, true, local, process],
    [local, false, false, local, local],
    [local, false, true, local, process],
    [local, true, false, local, local],
    [local, true, true, local, process],
    [cloud, false, false, cloud, cloud],
    [cloud, false, true, cloud, process],
    [cloud, true, false, cloud, cloud],
    [cloud, true, true, cloud, process],
  ])(
    "target %j, localContainer %s, hostProcess %s",
    (target, localContainer, hostProcess, onDesktop, onAlwaysOn) => {
      // An absent switch and one that was turned off again are the same setting.
      const spellings = (name: string, on: boolean) =>
        on ? [{ [name]: true }] : [{}, { [name]: false }]
      for (const container of spellings("localContainer", localContainer))
        for (const opted of spellings("hostProcess", hostProcess)) {
          const runtime = {
            source: { kind: "catalog", catalogEntryId: "node" },
            sizeClassId: "small",
            isolationMinimum: "gvisor",
            ...(target && { target }),
            ...container,
            ...opted,
            updatedAt: 7,
          }
          for (const [alwaysOn, expected] of [
            [false, onDesktop],
            [true, onAlwaysOn],
          ] as const) {
            const next = withRunTarget(runtime, alwaysOn)
            expect(next).toEqual({
              source: { kind: "catalog", catalogEntryId: "node" },
              sizeClassId: "small",
              isolationMinimum: "gvisor",
              target: expected,
              updatedAt: 7,
            })
            expect(runtimeSelectionProblems(next)).toEqual([])
          }
        }
    }
  )

  it("leaves a selection of today alone, whichever of the five it is", () => {
    for (const target of [{ kind: "follow" }, auto, local, cloud, process]) {
      const runtime = { source: { kind: "auto" }, target, updatedAt: 1 }
      expect(withRunTarget(runtime, true)).toBe(runtime)
    }
  })
})

describe("the upgrade", () => {
  /** The database as the version before the upgrade left it. */
  async function stored(tables: Record<string, Row[]>): Promise<void> {
    const old = new Dexie(NAME)
    old.use(createEncryptedContentMiddleware(NAME))
    old.version(302).stores(CURRENT_SCHEMA)
    await old.transaction("rw", Object.keys(tables), async () => {
      for (const [table, rows] of Object.entries(tables)) await old.table(table).bulkPut(rows)
    })
    old.close()
  }

  async function upgraded() {
    const db = new CogniaDB(NAME)
    try {
      await db.open()
      const byId = (rows: { id: string }[]) =>
        new Map(rows.map((row) => [row.id, row as never as Row]))
      return {
        rows: byId(await db.projectEnvironments.toArray()),
        versions: byId(await db.projectEnvironmentVersions.toArray()),
      }
    } finally {
      db.close()
    }
  }

  const environment = (id: string, over: Row = {}): Row => ({
    id,
    projectId: "p",
    name: id,
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 4,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  })
  const hostProcess = { source: { kind: "auto" }, hostProcess: true, updatedAt: 1 }

  beforeEach(async () => {
    await Dexie.delete(NAME)
    activateAccountContentCipher(await AccountContentCipher.createForTesting("run-target", NAME))
  })
  afterEach(async () => {
    headless.mockReturnValue(false)
    await Dexie.delete(NAME)
    __resetAccountContentCipherForTesting()
  })

  it("converts definitions and their versions, and changes nothing else about them", async () => {
    headless.mockReturnValue(true)
    await stored({
      projectEnvironments: [
        environment("opted-out", { runtime: hostProcess }),
        environment("plain"),
      ],
      projectEnvironmentVersions: [
        { id: "v1", environmentId: "opted-out", version: 1, runtime: hostProcess },
        { id: "v2", environmentId: "plain", version: 1 },
      ],
    })
    const { rows, versions } = await upgraded()
    const runtime = { source: { kind: "auto" }, target: process, updatedAt: 1 }
    expect(rows.get("opted-out")).toEqual(
      environment("opted-out", { runtime, updatedAt: expect.any(Number) })
    )
    expect(rows.get("plain")).toEqual(environment("plain"))
    expect(versions.get("v1")).toEqual({
      id: "v1",
      environmentId: "opted-out",
      version: 1,
      runtime,
    })
    expect(versions.get("v2")).toEqual({ id: "v2", environmentId: "plain", version: 1 })
  })

  // What `hostProcess` meant depends on the Host, which a device does not know.
  it("sends a Host's converted rows to its devices again, past every stamp they have seen", async () => {
    const future = Date.now() + 60_000
    await stored({
      projectEnvironments: [
        environment("changed", { runtime: hostProcess }),
        environment("newest", { updatedAt: future }),
      ],
      syncTombstones: [{ table: "projectEnvironments", id: "gone", deletedAt: future + 5 }],
    })
    const { rows } = await upgraded()
    expect(rows.get("changed")!.updatedAt).toBe(future + 6)
    expect(rows.get("newest")!.updatedAt).toBe(future)
  })

  it("leaves the stamps of a Host's copy on a device, which the Host replaces", async () => {
    await stored({
      projectEnvironments: [
        environment("copy", { runtime: hostProcess, updatedAt: 5, syncedFromHostAt: 5 }),
      ],
    })
    expect((await upgraded()).rows.get("copy")).toMatchObject({
      runtime: { target: auto },
      updatedAt: 5,
      syncedFromHostAt: 5,
    })
  })
})
