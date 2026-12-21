import nodeFs from "node:fs"
import os from "node:os"
import path from "node:path"

import table from "../../../hooks/workspace-trust-conformance.json"
import {
  TrustFileError,
  canonicalPath,
  checkTrustRoots,
  grantKey,
  isTrusted,
  readTrustFile,
  repositoryRoot,
  revokeFolder,
  TRUST_LOCK_STALE_MS,
  setTrustEnforced,
  trustFolder,
  trustLockPath,
  trustStatus,
  trustedFoldersPath,
  withTrustLock,
} from "./trusted-folders"

type LayoutItem = {
  dir?: string
  file?: string
  text?: string
  symlink?: string
  target?: string
  unixOnly?: boolean
}

const unix = process.platform !== "win32"
const tmpDirs: string[] = []

function tempRoot(): string {
  const dir = nodeFs.realpathSync.native(
    nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-trust-"))
  )
  tmpDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tmpDirs) nodeFs.rmSync(dir, { recursive: true, force: true })
})

it("refuses to promote a worktree grant to the home directory", () => {
  const home = tempRoot()
  const tree = path.join(home, "tree")
  const admin = path.join(home, ".git/worktrees/tree")
  nodeFs.mkdirSync(tree)
  nodeFs.mkdirSync(admin, { recursive: true })
  nodeFs.writeFileSync(path.join(tree, ".git"), "gitdir: ../.git/worktrees/tree")
  nodeFs.writeFileSync(path.join(admin, "commondir"), "../..")
  nodeFs.writeFileSync(path.join(admin, "gitdir"), "../../../tree/.git")
  expect(repositoryRoot(tree, home)).toBe(tree)
})

function buildLayout(): string {
  const root = tempRoot()
  for (const item of table.layout as LayoutItem[]) {
    if (item.unixOnly && !unix) continue
    if (item.dir) nodeFs.mkdirSync(path.join(root, item.dir), { recursive: true })
    else if (item.file) {
      nodeFs.mkdirSync(path.dirname(path.join(root, item.file)), { recursive: true })
      nodeFs.writeFileSync(path.join(root, item.file), item.text!.replaceAll("{root}", root))
    } else if (item.symlink) {
      nodeFs.symlinkSync(path.join(root, item.target!), path.join(root, item.symlink))
    }
  }
  return root
}

function caseInsensitive(root: string): boolean {
  const probe = path.join(root, "CaseProbe")
  nodeFs.writeFileSync(probe, "")
  const insensitive = nodeFs.existsSync(path.join(root, "caseprobe"))
  nodeFs.rmSync(probe)
  return insensitive
}

let n = 0
/** A fresh cognia home beside the layout, holding `trusted`. */
function homeWith(root: string, trusted: string[], enforce?: boolean): string {
  const home = path.join(root, `.home-${n++}`)
  nodeFs.mkdirSync(home)
  const body: Record<string, unknown> = { folders: trusted.map((t) => path.join(root, t)) }
  if (enforce !== undefined) body.enforce = enforce
  nodeFs.writeFileSync(trustedFoldersPath(home), JSON.stringify(body))
  return home
}

const rel = (root: string, absolute: string | undefined) =>
  absolute === undefined ? null : path.relative(root, absolute).split(path.sep).join("/")

describe("workspace trust conformance (hooks/workspace-trust-conformance.json)", () => {
  const root = buildLayout()
  const insensitive = caseInsensitive(root)

  for (const c of table.cases) {
    const skip =
      ("unixOnly" in c && c.unixOnly && !unix) ||
      ("caseInsensitiveOnly" in c && c.caseInsensitiveOnly && !insensitive)
    ;(skip ? it.skip : it)(c.name, () => {
      const home = homeWith(root, c.trusted, "enforce" in c ? c.enforce : undefined)
      const status = trustStatus({ home, osHome: null }, path.join(root, c.query))
      expect(status.restricted).toBe(c.expect.restricted)
      expect(rel(root, status.root)).toBe(c.expect.root)
      expect(rel(root, status.matched)).toBe(c.expect.matched)
    })
  }

  for (const g of table.grants) {
    it(g.name, () => {
      const home = homeWith(root, [])
      const query = path.join(root, g.query)
      expect(trustFolder(home, query, null).restricted).toBe(false)
      const stored = readTrustFile(home).folders
      expect(stored.map((s) => rel(root, s))).toEqual([g.stored])
      trustFolder(home, query, null)
      expect(readTrustFile(home).folders).toHaveLength(1)
    })
  }

  for (const r of table.revokes) {
    it(r.name, () => {
      const home = homeWith(root, r.trusted)
      const removed = revokeFolder(home, path.join(root, r.query), null).map((s) => rel(root, s))
      expect(removed.sort()).toEqual(r.removed)
      expect(readTrustFile(home).folders.map((s) => rel(root, s))).toEqual(r.remaining)
    })
  }

  it("keeps one grant id per entry through the grantIdentity sequence", () => {
    const home = homeWith(root, [])
    const saved = new Map<string, string>()
    table.grantIdentity.forEach((step, index) => {
      const at = (p: string) => path.join(root, p)
      if (step.op === "grant") trustFolder(home, at(step.path!), null)
      else if (step.op === "revoke") revokeFolder(home, at(step.path!), null)
      else if (step.op === "enforce") setTrustEnforced(home, step.value as boolean)
      else if (step.op === "expectGrant") {
        const grant = trustStatus({ home, osHome: null }, at(step.path!)).grant
        if ("save" in step && step.save) {
          expect([index, grant]).toEqual([index, expect.stringMatching(/^[0-9a-f]{32}$/)])
          saved.set(step.save, grant!)
        } else if ("not" in step && step.not) {
          expect(grant).toBeDefined()
          expect(grant).not.toBe(saved.get(step.not))
        } else {
          const name = (step as { is: string | null }).is
          expect([index, grant]).toEqual([index, name === null ? undefined : saved.get(name)])
        }
      } else throw new Error(`unknown op ${step.op}`)
    })
    const file = readTrustFile(home)
    expect(Object.keys(file.grants).sort()).toEqual([...file.folders].sort())
  })

  for (const h of table.homeCases) {
    it(h.name, () => {
      const osHome = path.join(root, table.home)
      expect(rel(root, grantKey(canonicalPath(path.join(root, h.query)), osHome))).toBe(h.root)
    })
  }
})

describe("the trust file", () => {
  it("is enforced and trusts nothing when absent", () => {
    const root = tempRoot()
    const home = path.join(root, "home")
    expect(readTrustFile(home)).toEqual({ enforce: true, folders: [], remotes: [], grants: {} })
    expect(isTrusted(home, root)).toBe(false)
    expect(isTrusted(home, " ")).toBe(false)
  })

  it.each(table.invalidFiles)(
    "restricts every folder and refuses writes when it reads %s",
    (broken) => {
      const root = tempRoot()
      const file = trustedFoldersPath(root)
      nodeFs.writeFileSync(file, broken)
      const status = trustStatus({ home: root, osHome: null }, root)
      expect(status.restricted).toBe(true)
      expect(status.error).toMatch(/cannot be used/)
      expect(() => trustFolder(root, root, null)).toThrow(TrustFileError)
      expect(() => revokeFolder(root, root, null)).toThrow(TrustFileError)
      expect(() => setTrustEnforced(root, false)).toThrow(TrustFileError)
      expect(nodeFs.readFileSync(file, "utf8")).toBe(broken)
    }
  )

  it("reads the desktop's shape and the older folders-only shape as enforced", () => {
    const root = tempRoot()
    nodeFs.writeFileSync(trustedFoldersPath(root), JSON.stringify({ folders: [root] }))
    expect(readTrustFile(root).enforce).toBe(true)
    expect(isTrusted(root, root)).toBe(true)
  })

  it("switches enforcement off and back without trusting anything", () => {
    const root = tempRoot()
    const folder = path.join(root, "work")
    nodeFs.mkdirSync(folder)
    expect(isTrusted(root, folder)).toBe(false)
    setTrustEnforced(root, false)
    expect(isTrusted(root, folder)).toBe(true)
    expect(readTrustFile(root)).toEqual({
      enforce: false,
      folders: [],
      remotes: [],
      grants: {},
    })
    setTrustEnforced(root, true)
    expect(isTrusted(root, folder)).toBe(false)
  })

  it("sees another writer's revocation at the next read", () => {
    const root = tempRoot()
    const folder = path.join(root, "repo")
    nodeFs.mkdirSync(folder)
    trustFolder(root, folder, null)
    expect(isTrusted(root, folder)).toBe(true)
    nodeFs.writeFileSync(trustedFoldersPath(root), '{"enforce":true,"folders":[]}')
    expect(isTrusted(root, folder)).toBe(false)
  })

  it("checks a turn's folders together for the sidecar", () => {
    const root = tempRoot()
    for (const dir of ["a", "b"]) nodeFs.mkdirSync(path.join(root, dir))
    const [a, b] = [path.join(root, "a"), path.join(root, "b")]
    trustFolder(root, a, null)
    expect(checkTrustRoots({ home: root, osHome: null }, [a])).toEqual({
      restricted: false,
      folders: [{ path: a, restricted: false }],
    })
    const both = checkTrustRoots({ home: root, osHome: null }, [a, b, " "])
    expect(both.restricted).toBe(true)
    expect(both.folders.map((f) => f.restricted)).toEqual([false, true, true])
    expect(checkTrustRoots({ home: root, osHome: null }, []).restricted).toBe(false)
  })

  it("gives an entry written by hand a grant id at the next write, and keeps it", () => {
    const root = tempRoot()
    nodeFs.writeFileSync(trustedFoldersPath(root), JSON.stringify({ folders: [root] }))
    expect(trustStatus({ home: root, osHome: null }, root).grant).toBeUndefined()
    setTrustEnforced(root, true)
    const minted = trustStatus({ home: root, osHome: null }, root).grant
    expect(minted).toMatch(/^[0-9a-f]{32}$/)
    setTrustEnforced(root, true)
    expect(trustStatus({ home: root, osHome: null }, root).grant).toBe(minted)
    const stored = JSON.parse(nodeFs.readFileSync(trustedFoldersPath(root), "utf8"))
    expect(stored.grants).toEqual({ [root]: minted })
  })

  it("keeps the desktop's remote-folder entries and their grant ids across its own writes", () => {
    const root = tempRoot()
    const folder = path.join(root, "work")
    nodeFs.mkdirSync(folder)
    const remote = "ssh-remote://ssh-1/SHA256:abc/srv/app"
    nodeFs.writeFileSync(
      trustedFoldersPath(root),
      JSON.stringify({ folders: [], remotes: [remote], grants: { [remote]: "f".repeat(32) } })
    )
    trustFolder(root, folder, null)
    revokeFolder(root, folder, null)
    setTrustEnforced(root, true)
    const stored = JSON.parse(nodeFs.readFileSync(trustedFoldersPath(root), "utf8"))
    expect(stored.remotes).toEqual([remote])
    expect(stored.grants).toEqual({ [remote]: "f".repeat(32) })
    // A remote key is never a local folder to this CLI.
    expect(isTrusted(root, remote)).toBe(false)
  })

  it("refuses a file whose remotes are not a list of keys", () => {
    const root = tempRoot()
    nodeFs.writeFileSync(trustedFoldersPath(root), JSON.stringify({ remotes: "ssh-remote://x" }))
    expect(() => readTrustFile(root)).toThrow(/remotes is not a list of keys/)
  })

  ;(unix ? it : it.skip)("is written private, leaving no temporary files", () => {
    const root = tempRoot()
    trustFolder(root, root, null)
    expect(nodeFs.statSync(trustedFoldersPath(root)).mode & 0o777).toBe(0o600)
    expect(nodeFs.readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  ;(unix ? it : it.skip)(
    "invalidates its read cache when atomically replaced with identical mtime and size",
    () => {
      const root = tempRoot()
      const file = trustedFoldersPath(root)
      const a = path.join(root, "alpha")
      const b = path.join(root, "bravo")
      nodeFs.mkdirSync(a)
      nodeFs.mkdirSync(b)

      // Both payloads have identical byte length.
      const firstBody = `${JSON.stringify({ enforce: true, folders: [a] }, null, 2)}\n`
      const secondBody = `${JSON.stringify({ enforce: true, folders: [b] }, null, 2)}\n`
      expect(Buffer.byteLength(firstBody)).toBe(Buffer.byteLength(secondBody))

      nodeFs.writeFileSync(file, firstBody)
      const fixedTime = new Date(1_700_000_000_000)
      nodeFs.utimesSync(file, fixedTime, fixedTime)
      expect(readTrustFile(root).folders).toEqual([a])

      // Replace via a distinct inode carrying the exact same mtime and byte size.
      const replacement = `${file}.swap`
      nodeFs.writeFileSync(replacement, secondBody)
      nodeFs.utimesSync(replacement, fixedTime, fixedTime)
      nodeFs.renameSync(replacement, file)

      expect(readTrustFile(root).folders).toEqual([b])
    }
  )
})

describe("the writers' lock", () => {
  const foreignLock = (home: string, pid: number, at: number) =>
    nodeFs.writeFileSync(
      trustLockPath(trustedFoldersPath(home)),
      JSON.stringify({ pid, at, token: "someone-else" })
    )

  ;(unix ? it : it.skip)("makes a write wait for a live writer and never overwrite it", () => {
    const root = tempRoot()
    foreignLock(root, process.ppid, Date.now())
    expect(() => withTrustLock(trustLockPath(trustedFoldersPath(root)), 50, () => "never")).toThrow(
      /another writer is changing it \(process \d+\)/
    )
    expect(nodeFs.existsSync(trustedFoldersPath(root))).toBe(false)
    nodeFs.rmSync(trustLockPath(trustedFoldersPath(root)))
    setTrustEnforced(root, false)
    expect(readTrustFile(root).enforce).toBe(false)
    expect(nodeFs.existsSync(trustLockPath(trustedFoldersPath(root)))).toBe(false)
  })

  it("serializes publication and release with stale recovery", () => {
    const lock = trustLockPath(trustedFoldersPath(tempRoot()))
    withTrustLock(lock, 50, () => expect(nodeFs.existsSync(lock + ".guard")).toBe(true))
    expect(nodeFs.existsSync(lock + ".guard")).toBe(false)
  })
  it("takes over a lock older than any write", () => {
    const root = tempRoot()
    foreignLock(root, process.pid, Date.now() - TRUST_LOCK_STALE_MS - 1_000)
    setTrustEnforced(root, false)
    expect(readTrustFile(root).enforce).toBe(false)
  })

  ;(unix ? it : it.skip)("takes over a lock whose process is gone", () => {
    const root = tempRoot()
    // A pid far above any live process on the test machine.
    foreignLock(root, 2_000_000_000, Date.now())
    setTrustEnforced(root, false)
    expect(readTrustFile(root).enforce).toBe(false)
  })

  it("refuses to publish once its lock was taken over, and leaves the successor's lock", () => {
    const root = tempRoot()
    const lock = trustLockPath(trustedFoldersPath(root))
    expect(() =>
      withTrustLock(lock, 50, (assertHeld) => {
        assertHeld()
        foreignLock(root, process.pid, Date.now())
        assertHeld()
      })
    ).toThrow(/took over its lock/)
    expect(JSON.parse(nodeFs.readFileSync(lock, "utf8")).token).toBe("someone-else")
  })
})
