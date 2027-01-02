import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"

import { createSourceFiles, isTestFile } from "./source-files.ts"
import { tmpRepo, writeFiles } from "./test-support.ts"

test("sources, configuration and the directories looked through, in one order", async (t) => {
  const root = await tmpRepo(t, {
    "b.ts": "",
    "a.md": "",
    "package.json": "{}",
    "image.png": "",
    "src/z.py": "",
    "src/deep/y.rs": "",
    "src/tsconfig.json": "{}",
    ".hidden/x.ts": "",
    ".eslintrc.js": "",
    "node_modules/pkg/index.js": "",
    "src/node_modules/pkg/index.js": "",
  })
  assert.deepEqual(createSourceFiles(root).list(), {
    sources: ["a.md", "b.ts", "src/deep/y.rs", "src/z.py"],
    configs: ["package.json", "src/tsconfig.json"],
    directories: ["", "src", "src/deep"],
  })
  assert.deepEqual(createSourceFiles(root).list("src/deep"), {
    sources: ["src/deep/y.rs"],
    configs: [],
    directories: ["src/deep"],
  })
  assert.deepEqual(createSourceFiles(root).list("node_modules").sources, [])
})

test("ignore files count the way git counts them", async (t) => {
  const root = await tmpRepo(t, {
    ".gitignore": "*.gen.ts\n/dist/\nlogs/*\n!logs/keep.ts\n",
    "a.gen.ts": "",
    "a.ts": "",
    "dist/out.ts": "",
    "src/dist/in.ts": "",
    "logs/x.ts": "",
    "logs/keep.ts": "",
    // Deeper rules win, for their own directory only.
    "src/.gitignore": "!b.gen.ts\nlocal.ts\n",
    "src/b.gen.ts": "",
    "src/local.ts": "",
    "local.ts": "",
    // Nothing below an ignored directory can be taken back in.
    "dist/.gitignore": "!out.ts\n",
  })
  const files = createSourceFiles(root)
  assert.deepEqual(files.list().sources, [
    "a.ts",
    "local.ts",
    "logs/keep.ts",
    "src/b.gen.ts",
    "src/dist/in.ts",
  ])
  assert.equal(files.classify("dist/out.ts"), "none")
  assert.equal(files.classify("src/b.gen.ts"), "source")
  await writeFiles(root, { ".gitignore": "" })
  assert.equal(files.classify("dist/out.ts"), "none", "rules are read once")
  files.refresh()
  assert.equal(files.classify("dist/out.ts"), "source")
})

test("a path is judged as it is on disk, or by name alone when it is gone", async (t) => {
  const root = await tmpRepo(t, {
    ".gitignore": "*\n!*/\n!*.ts\n",
    "src/a.ts": "",
    "src/a.py": "",
  })
  const files = createSourceFiles(root)
  for (const [rel, kind, expected] of [
    ["src/a.ts", "source", "source"],
    ["src/a.py", "none", "other"],
    ["src", "directory", "other"],
    ["src/gone.ts", "none", "source"],
    [".gitignore", "rules", "rules"],
    ["src/.gitignore", "rules", "rules"],
    ["node_modules/a.ts", "none", "none"],
    ["src/.cache/a.ts", "none", "none"],
  ] as const) {
    assert.equal(files.classify(rel), kind, rel)
    assert.equal(files.expected(rel), expected, rel)
  }
})

test("links and hidden files are never read", async (t) => {
  const root = await tmpRepo(t, { "src/a.ts": "", ".env/a.ts": "", "other/b.ts": "" })
  const outside = await tmpRepo(t, { "c.ts": "" })
  await fsp.symlink(path.join(root, "src/a.ts"), path.join(root, "linked.ts"))
  await fsp.symlink(outside, path.join(root, "away"))
  const files = createSourceFiles(root)
  assert.deepEqual(files.list().sources, ["other/b.ts", "src/a.ts"])
  assert.equal(files.classify("linked.ts"), "none")
  assert.equal(files.classify("away/c.ts"), "none")
  assert.equal(files.resolve("src/a.ts"), path.join(root, "src/a.ts"))
  for (const rel of [
    "linked.ts",
    "away/c.ts",
    "../x.ts",
    "/etc/hosts",
    "src",
    "gone.ts",
    ".env/a.ts",
  ])
    assert.equal(files.resolve(rel), null, rel)
})

test("what the host excludes stands above the repository's own rules", async (t) => {
  const root = await tmpRepo(t, {
    ".gitignore": "!keys.ts\n!vault/\n",
    "a.ts": "",
    "keys.ts": "",
    "deep/keys.ts": "",
    // A file pattern that takes the directory of that name back in.
    "token/b.ts": "",
    "vault/c.ts": "",
    "vault/deep/d.ts": "",
  })
  const files = createSourceFiles(root, ["keys.ts", "token", "!token/", "vault/"])
  assert.deepEqual(files.list(), {
    sources: ["a.ts", "token/b.ts"],
    configs: [],
    directories: ["", "deep", "token"],
  })
  for (const rel of ["keys.ts", "deep/keys.ts", "vault/c.ts", "vault/deep/d.ts"]) {
    assert.equal(files.classify(rel), "none", rel)
    assert.equal(files.expected(rel), "none", rel)
    assert.equal(files.resolve(rel), null, rel)
  }
  assert.equal(files.resolve("token/b.ts"), path.join(root, "token/b.ts"))
})

test("letter case counts in rules where it counts in file names", async (t) => {
  const root = await tmpRepo(t, { ".gitignore": "Build/\n", "build/a.ts": "", "src/KEY.ts": "" })
  const sources = (ignoresCase: boolean) =>
    createSourceFiles(root, ["key.ts"], { ignoresCase }).list().sources
  assert.deepEqual(sources(true), [])
  assert.deepEqual(sources(false), ["build/a.ts", "src/KEY.ts"])
})

test(
  "a directory that cannot be read leaves out no other",
  // Windows has no such permission, and root passes it over.
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const root = await tmpRepo(t, { "closed/a.ts": "", "open/b.ts": "" })
    fs.chmodSync(path.join(root, "closed"), 0)
    const { sources } = createSourceFiles(root).list()
    fs.chmodSync(path.join(root, "closed"), 0o755)
    assert.deepEqual(sources, ["open/b.ts"])
  }
)

test("test files are known by the names test runners use", () => {
  for (const yes of [
    "a.test.ts",
    "src/a.spec.tsx",
    "tests/helper.ts",
    "test/a.py",
    "__tests__/a.ts",
    "e2e/login.ts",
    "test_a.py",
    "pkg/conftest.py",
    "a.stories.tsx",
    "store_test.py",
  ])
    assert.equal(isTestFile(yes), true, yes)
  for (const no of ["a.ts", "latest.ts", "contest/a.ts", "testing.ts", "src/test-id.ts"])
    assert.equal(isTestFile(no), false, no)
})
