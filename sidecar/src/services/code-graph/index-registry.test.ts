// One index service per repository per process, alive while someone holds it.

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { heldIndexes, holdIndex, reportFileChanges, setIndexOpener } from "./index-registry.ts"
import type { IndexService } from "./index-service.ts"

/** A service that only counts what the registry does with it. */
function fake(root: string) {
  const counts = { watch: 0, dispose: 0 }
  const reported: string[] = []
  const service = {
    root,
    watch: () => {
      counts.watch += 1
    },
    dispose: () => {
      counts.dispose += 1
    },
    reportChanges: (paths: readonly string[]) => void reported.push(...paths),
  } as unknown as IndexService
  return { service, counts, reported }
}

function withOpener(run: (opened: ReturnType<typeof fake>[]) => Promise<void> | void) {
  return async () => {
    const opened: ReturnType<typeof fake>[] = []
    const previous = setIndexOpener((root) => {
      const made = fake(root)
      opened.push(made)
      return made.service
    })
    try {
      await run(opened)
    } finally {
      setIndexOpener(previous)
    }
  }
}

test(
  "holders of one repository share its service until the last one lets go",
  withOpener(async (opened) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-registry-"))
    try {
      const first = holdIndex(root)
      const second = holdIndex(root, { watch: false })
      assert.equal(first.service, second.service)
      assert.equal(opened.length, 1)
      assert.equal(opened[0]!.counts.watch, 1, "only the holder that asked starts the watcher")

      first.release()
      first.release()
      assert.equal(opened[0]!.counts.dispose, 0, "a second release of one hold changes nothing")
      second.release()
      assert.equal(opened[0]!.counts.dispose, 1)
      assert.equal(heldIndexes().size, 0)

      const again = holdIndex(root)
      assert.notEqual(again.service, first.service, "after the last release a new service opens")
      again.release()
    } finally {
      await fsp.rm(root, { recursive: true, force: true })
    }
  })
)

test(
  "two spellings of one directory share it; the first spelling names it",
  withOpener(async (opened) => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-registry-"))
    const real = path.join(base, "repo")
    const link = path.join(base, "link")
    fs.mkdirSync(real)
    fs.symlinkSync(real, link)
    try {
      const viaLink = holdIndex(`${link}/`)
      const viaReal = holdIndex(real)
      assert.equal(viaLink.service, viaReal.service)
      assert.equal(opened.length, 1)
      assert.equal(viaLink.service.root, link)
      assert.deepEqual([...heldIndexes().values()], [2])
      viaLink.release()
      viaReal.release()
    } finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  })
)

test(
  "different repositories get different services",
  withOpener(async (opened) => {
    const a = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-registry-a-"))
    const b = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-registry-b-"))
    try {
      const ha = holdIndex(a)
      const hb = holdIndex(b)
      assert.notEqual(ha.service, hb.service)
      assert.equal(opened.length, 2)
      ha.release()
      assert.equal(opened[1]!.counts.dispose, 0)
      hb.release()
    } finally {
      await fsp.rm(a, { recursive: true, force: true })
      await fsp.rm(b, { recursive: true, force: true })
    }
  })
)

test(
  "a written file is reported to every open index, and one that fails keeps none from hearing",
  withOpener(async (opened) => {
    const a = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-registry-a-"))
    const b = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-registry-b-"))
    try {
      reportFileChanges(["/nobody/listens.ts"])
      const holds = [holdIndex(a), holdIndex(b)]
      opened[0]!.service.reportChanges = () => {
        throw new Error("closing")
      }
      reportFileChanges([path.join(b, "x.ts")])
      assert.deepEqual(opened[1]!.reported, [path.join(b, "x.ts")])
      for (const hold of holds) hold.release()
      reportFileChanges([path.join(b, "y.ts")])
      assert.equal(opened[1]!.reported.length, 1)
    } finally {
      await fsp.rm(a, { recursive: true, force: true })
      await fsp.rm(b, { recursive: true, force: true })
    }
  })
)
