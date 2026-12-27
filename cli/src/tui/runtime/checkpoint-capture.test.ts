import { createCheckpointCapture, preMutationSnapshotsOf } from "./checkpoint-capture"
import { createCheckpointStore, type CheckpointFs } from "./checkpoint-store"

function memFs(): CheckpointFs & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    read: (p) => files.get(p) ?? null,
    write: (p, d) => void files.set(p, d),
    kind: (p) => (files.has(p) ? "file" : "absent"),
    remove: (p) => (files.delete(p), "removed"),
    removeTree: (p) => {
      for (const k of [...files.keys()]) if (k.startsWith(p)) files.delete(k)
    },
    mkdirp: () => {},
    listDir: (d) => [...files.keys()].filter((k) => k.startsWith(d)),
  }
}

describe("createCheckpointCapture", () => {
  it("commits each turn at its end with the persisted boundary read at its prompt", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "v0")
    let clock = 0
    const cap = createCheckpointCapture({
      home: "/home",
      getSessionId: () => "s1",
      fs,
      now: () => ++clock,
    })

    expect(cap.beginTurn(0, "p1")).toBe(0)
    cap.onToolCall("Edit", { file_path: "/proj/a.ts" }) // records v0
    fs.files.set("/proj/a.ts", "v1")
    cap.commit()

    cap.beginTurn(1, "p2")
    cap.onToolCall("Write", { file_path: "/proj/a.ts" }) // records v1
    fs.files.set("/proj/a.ts", "v2")
    cap.commit()

    const checkpoints = cap.list()
    expect(checkpoints.map((c) => [c.seq, c.userTurns, c.label])).toEqual([
      [1, 1, "p2"],
      [0, 0, "p1"],
    ])
    cap.store.rewindFiles("s1", 0)
    expect(fs.read("/proj/a.ts")).toBe("v0")
  })

  it("listing mid-turn leaves the running turn's capture whole (R04)", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "v0")
    const cap = createCheckpointCapture({ home: "/home", getSessionId: () => "s1", fs })
    expect(cap.beginTurn(0, "p1")).toBe(0)
    expect(cap.list()).toEqual([]) // the open turn is not a checkpoint yet
    cap.onToolCall("Edit", { file_path: "/proj/a.ts" }) // a late edit of the same turn
    fs.files.set("/proj/a.ts", "v1")
    cap.commit()

    const [cp] = cap.list()
    expect(cp!.files.map((f) => f.absPath)).toEqual(["/proj/a.ts"])
    cap.store.rewindFiles("s1", 0)
    expect(fs.read("/proj/a.ts")).toBe("v0")
  })

  it("ignores non-mutating tools and inputs without a path", () => {
    const fs = memFs()
    const cap = createCheckpointCapture({ home: "/home", getSessionId: () => "s1", fs })
    expect(cap.beginTurn(0, "p1")).toBe(0)
    cap.onToolCall("Grep", { pattern: "x" }) // not mutating
    cap.onToolCall("Edit", { pattern: "no path" }) // mutating but no path
    cap.commit()
    expect(cap.list()[0]!.files).toEqual([])
  })

  it("continues numbering after a restart so older checkpoints stay addressable", () => {
    const fs = memFs()
    fs.files.set("/proj/a.ts", "original")
    let clock = 0
    const make = () =>
      createCheckpointCapture({ home: "/home", getSessionId: () => "s1", fs, now: () => ++clock })

    const first = make()
    first.beginTurn(0, "edit")
    first.onToolCall("Edit", { file_path: "/proj/a.ts" })
    fs.files.set("/proj/a.ts", "changed")
    first.commit()

    // --continue: a new capture over the same session and the same disk.
    const second = make()
    second.beginTurn(1, "after restart")
    second.commit()
    expect(second.list().map((c) => c.seq)).toEqual([1, 0])
    second.store.rewindFiles("s1", 0)
    expect(fs.read("/proj/a.ts")).toBe("original")
  })

  it("commits a turn left open by a session switch to the session it ran in", () => {
    const fs = memFs()
    let sid = "s1"
    const store = createCheckpointStore({ home: "/home", fs })
    const cap = createCheckpointCapture({ home: "/home", getSessionId: () => sid, fs, store })
    cap.beginTurn(0, "a")
    cap.commit()
    cap.beginTurn(1, "b") // never ends: /clear replaced the session mid-turn
    sid = "s2"
    cap.beginTurn(0, "fresh")
    cap.commit()
    expect(cap.list().map((c) => [c.seq, c.label])).toEqual([[0, "fresh"]])
    expect(store.listCheckpoints("s1").map((c) => [c.seq, c.label])).toEqual([
      [1, "b"],
      [0, "a"],
    ])
  })
})

describe("pre-mutation frames", () => {
  it("decodes the sidecar frame and drops malformed entries", () => {
    const snapshots = preMutationSnapshotsOf({
      type: "file_pre_mutation",
      entries: [
        { path: "/w/a", before: "file", contentBase64: Buffer.from("hi").toString("base64") },
        { path: "/w/b", before: "absent" },
        { path: "/w/c", before: "directory" },
        { path: "/w/d", before: "file", omitted: "too-large" },
        { path: "relative", before: "absent" },
        { path: "/w/e", before: "file" },
        { path: "/w/f", before: "weird" },
        null,
      ],
    })
    expect(snapshots.map((s) => [s.absPath, s.before, s.omitted])).toEqual([
      ["/w/a", "file", undefined],
      ["/w/b", "absent", undefined],
      ["/w/c", "directory", undefined],
      ["/w/d", "file", "too-large"],
    ])
    expect(Buffer.from(snapshots[0]!.content!).toString()).toBe("hi")
    expect(preMutationSnapshotsOf({ type: "log" })).toEqual([])
    expect(preMutationSnapshotsOf(null)).toEqual([])
  })

  it("records frame snapshots into the open turn so a rewind restores them", () => {
    const fs = memFs()
    fs.files.set("/w/existing.txt", "CHANGED")
    fs.files.set("/w/created.txt", "new file")
    const cap = createCheckpointCapture({ home: "/home", getSessionId: () => "s1", fs })
    cap.beginTurn(1, "edit things")
    cap.onPreMutationFrame({
      type: "file_pre_mutation",
      sessionId: "s1",
      entries: [
        {
          path: "/w/existing.txt",
          before: "file",
          contentBase64: Buffer.from("ORIGINAL").toString("base64"),
        },
        { path: "/w/created.txt", before: "absent" },
      ],
    })
    cap.commit()
    const [cp] = cap.list()
    expect(cp!.files.map((f) => f.absPath).sort()).toEqual(["/w/created.txt", "/w/existing.txt"])
    cap.store.rewindFiles("s1", cp!.seq)
    expect(fs.read("/w/existing.txt")).toBe("ORIGINAL")
    expect(fs.files.has("/w/created.txt")).toBe(false)
  })
})
