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
  revokeFolder,
  setTrustEnforced,
  trustFolder,
  trustStatus,
  trustedFoldersPath,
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
    expect(readTrustFile(home)).toEqual({ enforce: true, folders: [] })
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
    expect(readTrustFile(root)).toEqual({ enforce: false, folders: [] })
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

  ;(unix ? it : it.skip)("is written private, leaving no temporary files", () => {
    const root = tempRoot()
    trustFolder(root, root, null)
    expect(nodeFs.statSync(trustedFoldersPath(root)).mode & 0o777).toBe(0o600)
    expect(nodeFs.readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})
