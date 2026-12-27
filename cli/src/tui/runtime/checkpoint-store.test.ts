import nodeFs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  canRetryRestore,
  prepareRedoFiles,
  createCheckpointStore,
  createMemoryRootedCheckpointFs,
  realCheckpointFs,
  type CheckpointFs,
  type PathKind,
} from "./checkpoint-store"

/** Build an on-disk checkpoint path the same way the store does (platform sep). */
function diskPath(...parts: string[]): string {
  return path.join("/home", "checkpoints", ...parts)
}

/** An in-memory tree: files with text, and directories (explicit or implied by a child). */
function memFs(): CheckpointFs & { files: Map<string, string>; dirs: Set<string> } {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const under = (p: string) => (k: string) => k.startsWith(p + path.sep)
  const kind = (p: string): PathKind => {
    if (files.has(p)) return "file"
    if (dirs.has(p) || [...files.keys()].some(under(p)) || [...dirs].some(under(p)))
      return "directory"
    return "absent"
  }
  return {
    files,
    dirs,
    read: (p) => files.get(p) ?? null,
    write: (p, d) => void files.set(p, d),
    kind,
    remove: (p) => {
      if (files.delete(p)) return "removed"
      if ([...files.keys()].some(under(p)) || [...dirs].some(under(p))) return "not-empty"
      dirs.delete(p)
      return "removed"
    },
    removeTree: (p) => {
      for (const k of [...files.keys()]) if (k === p || under(p)(k)) files.delete(k)
      for (const k of [...dirs]) if (k === p || under(p)(k)) dirs.delete(k)
    },
    mkdirp: (p) => void dirs.add(p),
    listDir: (d) => [...files.keys()].filter(under(d)),
  }
}

const meta = (seq: number, userTurns = seq, label = `t${seq}`) => ({
  userTurns,
  label,
  ts: seq,
  seq,
})

describe("checkpoint store", () => {
  it("records a pre-mutation backup once per segment, with the state the turn left", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "original")
    const store = createCheckpointStore({ home: "/home", fs })
    store.openSegment("s1")
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "edited")
    store.recordPreMutation("s1", "/proj/a.ts") // no-op second time
    const cp = store.commitCheckpoint("s1", meta(0))
    expect(cp.files).toHaveLength(1)
    expect(cp.files[0]).toMatchObject({
      absPath: "/proj/a.ts",
      before: "file",
      after: { kind: "file" },
    })
    expect(cp.userTurns).toBe(0)
  })

  it("restores file contents and removes what the turn created", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "original")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordPreMutation("s1", "/proj/a.ts")
    store.recordPreMutation("s1", "/proj/new.ts")
    fs.files.set("/proj/a.ts", "edited")
    fs.files.set("/proj/new.ts", "created")
    store.commitCheckpoint("s1", meta(0))
    const report = store.rewindFiles("s1", 0)
    expect(report.notRestored).toEqual([])
    expect(fs.read("/proj/a.ts")).toBe("original")
    expect(fs.kind("/proj/new.ts")).toBe("absent")
  })

  it("going back to an early checkpoint undoes every later turn too", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "a0")
    fs.files.set("/proj/b.ts", "b0")
    const store = createCheckpointStore({ home: "/home", fs })
    // Turn 0 edits A; turn 1 edits B and A again.
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "a1")
    store.commitCheckpoint("s1", meta(0))
    store.recordPreMutation("s1", "/proj/b.ts")
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/b.ts", "b1")
    fs.files.set("/proj/a.ts", "a2")
    store.commitCheckpoint("s1", meta(1))

    const report = store.rewindFiles("s1", 0)
    expect(report.notRestored).toEqual([])
    expect(report.restored.sort()).toEqual(["/proj/a.ts", "/proj/b.ts"])
    expect(fs.read("/proj/a.ts")).toBe("a0")
    expect(fs.read("/proj/b.ts")).toBe("b0")
  })

  it("keeps a file the user edited after the turn and reports it", () => {
    const fs = memFs()
    fs.files.set("/proj/untouched.ts", "v0")
    fs.files.set("/proj/edited.ts", "e0")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordPreMutation("s1", "/proj/untouched.ts")
    store.recordPreMutation("s1", "/proj/edited.ts")
    fs.files.set("/proj/untouched.ts", "v1")
    fs.files.set("/proj/edited.ts", "e1")
    store.commitCheckpoint("s1", meta(0))
    fs.files.set("/proj/edited.ts", "user-manual-edit")

    const report = store.rewindFiles("s1", 0)
    expect(report.restored).toEqual(["/proj/untouched.ts"])
    expect(report.notRestored).toEqual([{ absPath: "/proj/edited.ts", reason: "changed" }])
    expect(fs.read("/proj/untouched.ts")).toBe("v0")
    expect(fs.read("/proj/edited.ts")).toBe("user-manual-edit")
  })

  it("keeps a user edit across several turns that touched the same file", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "a0")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "a1")
    store.commitCheckpoint("s1", meta(0))
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "a2")
    store.commitCheckpoint("s1", meta(1))
    fs.files.set("/proj/a.ts", "mine")

    expect(store.rewindFiles("s1", 0).notRestored).toEqual([
      { absPath: "/proj/a.ts", reason: "changed" },
    ])
    expect(fs.read("/proj/a.ts")).toBe("mine")
  })

  it("removes a directory the turn created only once it is empty (R02)", () => {
    const fs = memFs()
    const store = createCheckpointStore({ home: "/home", fs })
    // The turn creates the directory and one file in it.
    store.recordSnapshot("s1", { absPath: "/proj/out", before: "absent" })
    store.recordSnapshot("s1", { absPath: "/proj/out/gen.txt", before: "absent" })
    fs.dirs.add("/proj/out")
    fs.files.set("/proj/out/gen.txt", "generated")
    store.commitCheckpoint("s1", meta(0))
    // Later the user keeps a note there.
    fs.files.set("/proj/out/note.md", "my notes")

    const report = store.rewindFiles("s1", 0)
    expect(fs.kind("/proj/out/gen.txt")).toBe("absent")
    expect(fs.read("/proj/out/note.md")).toBe("my notes")
    expect(report.restored).toEqual(["/proj/out/gen.txt"])
    expect(report.notRestored).toEqual([{ absPath: "/proj/out", reason: "not-empty" }])

    // Without the note the directory goes too.
    fs.files.delete("/proj/out/note.md")
    store.rewindFiles("s1", 0)
    expect(fs.kind("/proj/out")).toBe("absent")
  })

  it("reports a removal that fails instead of claiming it", () => {
    const fs = memFs()
    const store = createCheckpointStore({
      home: "/home",
      fs: {
        ...fs,
        remove: () => {
          throw new Error("EACCES: permission denied")
        },
      },
    })
    store.recordSnapshot("s1", { absPath: "/proj/new.ts", before: "absent" })
    fs.files.set("/proj/new.ts", "created")
    store.commitCheckpoint("s1", meta(0))
    expect(store.rewindFiles("s1", 0)).toEqual({
      restored: [],
      notRestored: [
        { absPath: "/proj/new.ts", reason: "failed", detail: "EACCES: permission denied" },
      ],
    })
  })

  it("follows a chain whose later turns were already rewound", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "a0")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "a1")
    store.commitCheckpoint("s1", meta(0))
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "a2")
    store.commitCheckpoint("s1", meta(1))
    // Files only back to #1, conversation kept: segment 1 no longer matches.
    store.rewindFiles("s1", 1)
    expect(fs.read("/proj/a.ts")).toBe("a1")
    // Going further back still reaches the oldest state.
    expect(store.rewindFiles("s1", 0).notRestored).toEqual([])
    expect(fs.read("/proj/a.ts")).toBe("a0")
  })

  it("undoes a move: removes the destination and rewrites the source", () => {
    const fs = memFs()
    fs.files.set("/proj/b.ts", "moved")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordSnapshot("s1", { absPath: "/proj/a.ts", before: "file", content: Buffer.from("A") })
    store.recordSnapshot("s1", { absPath: "/proj/b.ts", before: "absent" })
    store.commitCheckpoint("s1", meta(0))
    store.rewindFiles("s1", 0)
    expect(fs.read("/proj/a.ts")).toBe("A")
    expect(fs.kind("/proj/b.ts")).toBe("absent")
  })

  it("lets a pre-run snapshot replace a disk read that landed after the write", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "already-new")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordPreMutation("s1", "/proj/a.ts") // raced: read the new content
    store.recordSnapshot("s1", {
      absPath: "/proj/a.ts",
      before: "file",
      content: Buffer.from("original"),
    })
    store.recordSnapshot("s1", { absPath: "/proj/a.ts", before: "file", content: Buffer.from("x") })
    store.recordPreMutation("s1", "/proj/a.ts") // and a disk read never overrides it
    store.commitCheckpoint("s1", meta(0))
    store.rewindFiles("s1", 0)
    expect(fs.read("/proj/a.ts")).toBe("original")
  })

  it("reports what it could not snapshot", () => {
    const fs = memFs()
    fs.files.set("/proj/huge.bin", "kept")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordSnapshot("s1", { absPath: "/proj/huge.bin", before: "file", omitted: "too-large" })
    const cp = store.commitCheckpoint("s1", meta(0))
    expect(cp.files).toEqual([])
    expect(cp.unrestorable).toEqual([{ absPath: "/proj/huge.bin", reason: "too-large" }])
    expect(store.rewindFiles("s1", 0).notRestored).toEqual([
      { absPath: "/proj/huge.bin", reason: "too-large" },
    ])
    expect(fs.read("/proj/huge.bin")).toBe("kept")
  })

  it("reports a missing shadow", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "v0")
    const store = createCheckpointStore({ home: "/home", fs })
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "v1")
    const cp = store.commitCheckpoint("s1", meta(0))
    fs.files.delete(cp.files[0]!.shadowPath!)
    expect(store.rewindFiles("s1", 0).notRestored).toEqual([
      { absPath: "/proj/a.ts", reason: "shadow-missing" },
    ])
    expect(fs.read("/proj/a.ts")).toBe("v1")
  })

  it("lists committed checkpoints newest-first and reads them back from disk", () => {
    const fs = memFs()
    const store = createCheckpointStore({ home: "/home", fs })
    store.commitCheckpoint("s1", meta(0, 0, "first"))
    store.commitCheckpoint("s1", meta(1, 1, "second"))
    expect(store.listCheckpoints("s1").map((c) => c.label)).toEqual(["second", "first"])
    const reopened = createCheckpointStore({ home: "/home", fs })
    expect(reopened.listCheckpoints("s1").map((c) => [c.seq, c.userTurns])).toEqual([
      [1, 1],
      [0, 0],
    ])
    expect(reopened.listCheckpoints("nope")).toEqual([])
  })

  it("skips a corrupt meta and one in a shape this store never wrote", () => {
    const fs = memFs()
    const store = createCheckpointStore({ home: "/home", fs })
    store.commitCheckpoint("s1", meta(0, 0, "good"))
    fs.files.set(diskPath("s1", "8", "meta.json"), "{not json")
    fs.files.set(
      diskPath("s1", "9", "meta.json"),
      JSON.stringify({
        id: "s1-9",
        seq: 9,
        sessionId: "s1",
        ts: 9,
        label: "x",
        cellCount: 3,
        files: [],
      })
    )
    expect(store.listCheckpoints("s1").map((c) => c.label)).toEqual(["good"])
  })

  it("isolates sessions and continues segment numbering after reopening", () => {
    const fs = memFs()
    fs.files.set(diskPath("s1", "notes.txt"), "stray")
    const store = createCheckpointStore({ home: "/home", fs })
    expect(store.commitCheckpoint("s1", meta(0)).id).toBe("s1-0")
    expect(store.commitCheckpoint("s2", meta(0)).id).toBe("s2-0")
    const reopened = createCheckpointStore({ home: "/home", fs })
    expect(reopened.commitCheckpoint("s1", meta(1)).id).toBe("s1-1")
    expect(reopened.listCheckpoints("s2")).toHaveLength(1)
  })

  it("detaches the checkpoints of removed turns and keeps their files undoable", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "a0")
    const store = createCheckpointStore({ home: "/home", fs })
    store.commitCheckpoint("s1", meta(0, 0))
    store.recordPreMutation("s1", "/proj/a.ts")
    fs.files.set("/proj/a.ts", "a1")
    store.commitCheckpoint("s1", meta(1, 1))
    store.commitCheckpoint("s1", meta(2, 2))

    store.detachFrom("s1", 1)
    expect(store.listCheckpoints("s1").map((c) => [c.seq, c.detached === true])).toEqual([
      [2, true],
      [1, true],
      [0, false],
    ])
    store.rewindFiles("s1", 1)
    expect(fs.read("/proj/a.ts")).toBe("a0")
  })

  it("drops a checkpoint and every later one with their shadows", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "a0")
    const store = createCheckpointStore({ home: "/home", fs })
    store.commitCheckpoint("s1", meta(0))
    store.recordPreMutation("s1", "/proj/a.ts")
    const cp1 = store.commitCheckpoint("s1", meta(1))
    store.commitCheckpoint("s1", meta(2))
    store.dropFrom("s1", 1)
    expect(store.listCheckpoints("s1").map((c) => c.seq)).toEqual([0])
    expect(fs.read(cp1.files[0]!.shadowPath!)).toBeNull()
  })
})

describe("realCheckpointFs", () => {
  let home: string
  beforeEach(() => {
    home = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cp-"))
  })
  afterEach(() => nodeFs.rmSync(home, { recursive: true, force: true }))

  it("restores binary bytes and a recursively deleted tree", () => {
    const work = path.join(home, "work")
    const bin = path.join(work, "img.bin")
    const tree = path.join(work, "tree")
    const store = createCheckpointStore({ home, fs: realCheckpointFs })
    const bytes = Buffer.from([0, 255, 254, 10, 13, 0x80, 0xc3])
    store.recordSnapshot("s1", { absPath: bin, before: "file", content: bytes })
    store.recordSnapshot("s1", { absPath: tree, before: "directory" })
    store.recordSnapshot("s1", { absPath: path.join(tree, "empty"), before: "directory" })
    store.recordSnapshot("s1", {
      absPath: path.join(tree, "a.txt"),
      before: "file",
      content: Buffer.from("A"),
    })
    nodeFs.mkdirSync(work, { recursive: true })
    nodeFs.writeFileSync(bin, "garbled")
    store.commitCheckpoint("s1", meta(0))

    const report = createCheckpointStore({ home, fs: realCheckpointFs }).rewindFiles("s1", 0)
    expect(report.notRestored).toEqual([])
    expect(nodeFs.readFileSync(bin)).toEqual(bytes)
    expect(nodeFs.readFileSync(path.join(tree, "a.txt"), "utf8")).toBe("A")
    expect(nodeFs.statSync(path.join(tree, "empty")).isDirectory()).toBe(true)
  })

  it("keeps a created directory that now holds a file the checkpoint never saw", () => {
    const created = path.join(home, "work", "created")
    const store = createCheckpointStore({ home, fs: realCheckpointFs })
    store.recordPreMutation("s1", created)
    nodeFs.mkdirSync(created, { recursive: true })
    store.commitCheckpoint("s1", meta(0))
    nodeFs.writeFileSync(path.join(created, "note.md"), "mine")

    expect(store.rewindFiles("s1", 0).notRestored).toEqual([
      { absPath: created, reason: "not-empty" },
    ])
    expect(nodeFs.readFileSync(path.join(created, "note.md"), "utf8")).toBe("mine")

    nodeFs.rmSync(path.join(created, "note.md"))
    expect(store.rewindFiles("s1", 0).notRestored).toEqual([])
    expect(nodeFs.existsSync(created)).toBe(false)
  })

  it("round-trips a checkpoint through a fresh store", () => {
    const target = path.join(home, "a.ts")
    nodeFs.writeFileSync(target, "v0")
    const store = createCheckpointStore({ home, fs: realCheckpointFs })
    store.recordPreMutation("s1", target)
    nodeFs.writeFileSync(target, "v1")
    store.commitCheckpoint("s1", meta(0))

    const fresh = createCheckpointStore({ home, fs: realCheckpointFs })
    expect(fresh.listCheckpoints("s1")).toHaveLength(1)
    fresh.rewindFiles("s1", 0)
    expect(nodeFs.readFileSync(target, "utf8")).toBe("v0")
  })

  it("reports kinds and refuses to remove a non-empty directory", () => {
    const dir = path.join(home, "d")
    nodeFs.mkdirSync(dir)
    nodeFs.writeFileSync(path.join(dir, "f"), "x")
    expect(realCheckpointFs.kind(dir)).toBe("directory")
    expect(realCheckpointFs.kind(path.join(dir, "f"))).toBe("file")
    expect(realCheckpointFs.kind(path.join(dir, "missing"))).toBe("absent")
    expect(realCheckpointFs.remove(dir)).toBe("not-empty")
    expect(realCheckpointFs.remove(path.join(dir, "f"))).toBe("removed")
    expect(realCheckpointFs.remove(dir)).toBe("removed")
    expect(realCheckpointFs.read(path.join(home, "nope"))).toBeNull()
    expect(realCheckpointFs.listDir(path.join(home, "missing"))).toEqual([])
  })
})

describe("createMemoryRootedCheckpointFs", () => {
  it("rewinds real workspace files while the store record never reaches disk", () => {
    const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-ckpt-mem-"))
    try {
      const home = path.join(root, "home")
      const workspace = path.join(root, "work")
      nodeFs.mkdirSync(workspace)
      const file = path.join(workspace, "a.txt")
      const created = path.join(workspace, "new", "b.txt")
      nodeFs.writeFileSync(file, "original")
      const fs = createMemoryRootedCheckpointFs(path.join(home, "checkpoints"))
      const store = createCheckpointStore({ home, fs })
      store.openSegment("s1")
      store.recordPreMutation("s1", file)
      store.recordPreMutation("s1", created)
      nodeFs.writeFileSync(file, "edited")
      nodeFs.mkdirSync(path.dirname(created))
      nodeFs.writeFileSync(created, "made by the turn")
      store.commitCheckpoint("s1", meta(0, 0, "SECRET prompt label"))

      expect(store.listCheckpoints("s1").map((cp) => cp.label)).toEqual(["SECRET prompt label"])
      expect(nodeFs.existsSync(home)).toBe(false)

      const report = store.rewindFiles("s1", 0)
      expect(report.notRestored).toEqual([])
      expect(nodeFs.readFileSync(file, "utf8")).toBe("original")
      expect(nodeFs.existsSync(created)).toBe(false)

      store.dropFrom("s1", 0)
      expect(store.listCheckpoints("s1")).toEqual([])
      expect(nodeFs.existsSync(home)).toBe(false)
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports store directories, emptiness and removal like the disk does", () => {
    const fs = createMemoryRootedCheckpointFs("/home/checkpoints", memFs())
    fs.mkdirp("/home/checkpoints/s1/0")
    expect(fs.kind("/home/checkpoints/s1/0")).toBe("directory")
    fs.write("/home/checkpoints/s1/0/meta.json", "{}")
    fs.writeBytes!("/home/checkpoints/s1/0/shadow/1", Uint8Array.from([0, 255]))
    expect(fs.kind("/home/checkpoints/s1")).toBe("directory")
    expect(fs.size!("/home/checkpoints/s1/0/shadow/1")).toBe(2)
    expect(Array.from(fs.readBytes!("/home/checkpoints/s1/0/shadow/1")!)).toEqual([0, 255])
    expect(fs.listDir("/home/checkpoints/s1").sort()).toEqual([
      path.resolve("/home/checkpoints/s1/0/meta.json"),
      path.resolve("/home/checkpoints/s1/0/shadow/1"),
    ])
    expect(fs.remove("/home/checkpoints/s1/0")).toBe("not-empty")
    fs.removeTree("/home/checkpoints/s1")
    expect(fs.kind("/home/checkpoints/s1")).toBe("absent")
    expect(fs.listDir("/home/checkpoints")).toEqual([])
    expect(fs.read("/home/checkpoints/s1/0/meta.json")).toBeNull()
  })
})

describe("canRetryRestore", () => {
  it("keeps a backup only for paths it can still restore later (T09)", () => {
    const retry = (reason: Parameters<typeof canRetryRestore>[0]["reason"]) =>
      canRetryRestore({ absPath: "/w/a", reason })
    expect(retry("changed")).toBe(true)
    expect(retry("not-empty")).toBe(true)
    expect(retry("failed")).toBe(true)
    expect(retry("shadow-missing")).toBe(false)
    expect(retry("too-large")).toBe(false)
    expect(retry("unreadable")).toBe(false)
    expect(retry("outside-workspace")).toBe(false)
  })
})

it("uses private, byte-exact reverse shadows and refuses a mode change or symlink substitution", () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "redo-"))
  try {
    const file = path.join(dir, "exe")
    const created = path.join(dir, "created")
    nodeFs.writeFileSync(file, Buffer.from([255, 0, 23]), { mode: 0o755 })
    const pending = prepareRedoFiles(dir, realCheckpointFs, [file, created])
    expect(pending.skipped).toEqual([])
    nodeFs.writeFileSync(file, "prior")
    nodeFs.writeFileSync(created, "restored")
    const redo = pending.finish()
    expect(nodeFs.readdirSync(dir).sort()).toEqual(["created", "exe"])
    nodeFs.chmodSync(file, 0o600)
    expect(redo.conflicts()).toEqual([file])
    nodeFs.unlinkSync(file)
    nodeFs.symlinkSync(created, file)
    expect(redo.conflicts()).toEqual([file])
    nodeFs.unlinkSync(file)
    nodeFs.writeFileSync(file, "prior", { mode: 0o755 })
    expect(redo.conflicts()).toEqual([])
    expect(redo.restore().notRestored).toEqual([])
    expect(nodeFs.readFileSync(file)).toEqual(Buffer.from([255, 0, 23]))
    expect(nodeFs.existsSync(created)).toBe(false)
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true })
  }
})

it("retries only unfinished redo writes and still protects paths already restored", () => {
  const fs = memFs()
  const a = "/proj/a"
  const b = "/proj/b"
  const removed = "/proj/removed"
  fs.write(a, "new A")
  fs.write(b, "new B")
  const writes: string[] = []
  let fail = true
  const pending = prepareRedoFiles(
    "/home",
    {
      ...fs,
      write(file, content) {
        writes.push(file)
        if (file === b && fail) throw new Error("disk full")
        fs.write(file, content)
      },
    },
    [a, b, removed]
  )
  fs.write(a, "old A")
  fs.write(b, "old B")
  fs.write(removed, "old C")
  const redo = pending.finish()
  expect(redo.restore().notRestored).toEqual([
    { absPath: b, reason: "failed", detail: "disk full" },
  ])
  expect(fs.read(a)).toBe("new A")
  expect(fs.read(b)).toBe("old B")
  expect(fs.read(removed)).toBeNull()
  expect(redo.conflicts()).toEqual([])
  fs.write(a, "manual edit")
  fs.write(removed, "recreated")
  expect(redo.conflicts()).toEqual([a, removed])
  fs.write(a, "new A")
  fs.remove(removed)
  fail = false
  expect(redo.conflicts()).toEqual([])
  expect(redo.restore().notRestored).toEqual([])
  expect(fs.read(b)).toBe("new B")
  // A later failure restoring the transcript can retry the entire file step.
  expect(redo.conflicts()).toEqual([])
  expect(redo.restore().notRestored).toEqual([])
  expect(writes).toEqual([a, b, b])
})
