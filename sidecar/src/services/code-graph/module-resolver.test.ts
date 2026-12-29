import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import path from "node:path"

import { createModuleResolver } from "./module-resolver.ts"
import { createSourceFiles } from "./source-files.ts"
import { tmpRepo, writeFiles, type Files } from "../../../test-support/code-index.ts"

async function resolver(t: TestContext, files: Files) {
  const root = await tmpRepo(t, files)
  const { resolve, refresh } = createModuleResolver({
    root,
    files: () => createSourceFiles(root).list().sources,
  })
  return {
    root,
    refresh,
    /** The file's path, or why there is none. */
    to(from: string, specifier: string): string {
      const target = resolve(from, specifier)
      return target.state === "file" ? target.path : `(${target.state})`
    },
  }
}

const json = (value: unknown) => JSON.stringify(value)

test("relative imports are found as TypeScript finds them", async (t) => {
  const { to } = await resolver(t, {
    "src/a.ts": "",
    "src/util.ts": "",
    "src/view.tsx": "",
    "src/store/index.ts": "",
    "src/data.json": "{}",
    "src/style.css": "",
  })
  for (const [specifier, target] of [
    ["./util", "src/util.ts"],
    ["./util.js", "src/util.ts"],
    ["./view", "src/view.tsx"],
    ["./view.jsx", "src/view.tsx"],
    ["./store", "src/store/index.ts"],
    ["./util?worker", "src/util.ts"],
    ["../src/util", "src/util.ts"],
    // Not code: nothing in the index is meant.
    ["./data.json", "(outside)"],
    ["./style.css", "(outside)"],
    ["./gone", "(missing)"],
  ] as const)
    assert.equal(to("src/a.ts", specifier), target, specifier)
})

const paths = (target: string, more: object = {}) =>
  json({ compilerOptions: { paths: { "@/*": [target] } }, ...more })

test("aliases are those of the closest project that has the file", async (t) => {
  const { to } = await resolver(t, {
    "tsconfig.json": `// With comments, as TypeScript allows.\n${paths("./src/*", { exclude: ["app"] })}`,
    "src/util.ts": "",
    "src/only-here.ts": "",
    "src/a.ts": "",
    "app/tsconfig.json": paths("./lib/*"),
    "app/lib/util.ts": "",
    "app/page.tsx": "",
    // JavaScript, which neither project has.
    "app/run.mjs": "",
    "scripts/run.mjs": "",
  })
  assert.equal(to("src/a.ts", "@/util"), "src/util.ts")
  assert.equal(to("app/page.tsx", "@/util"), "app/lib/util.ts")
  assert.equal(to("src/a.ts", "@/gone"), "(missing)")
  // Its own project decides alone; what the next one means by it is another thing.
  assert.equal(to("app/page.tsx", "@/only-here"), "(missing)")
  // A file of no project asks the enclosing ones, the closest first.
  assert.equal(to("scripts/run.mjs", "@/util"), "src/util.ts")
  assert.equal(to("app/run.mjs", "@/util"), "app/lib/util.ts")
  assert.equal(to("app/run.mjs", "@/only-here"), "src/only-here.ts")
})

test("a project inherits aliases, and one that only refers to others has theirs", async (t) => {
  const { to } = await resolver(t, {
    "tsconfig.json": paths("./src/*"),
    "src/util.ts": "",
    // `paths` stay relative to the file they are written in.
    "packages/one/tsconfig.json": json({ extends: "../../tsconfig.json", include: ["src"] }),
    "packages/one/src/a.ts": "",
    "web/tsconfig.json": json({
      files: [],
      references: [{ path: "./tsconfig.app.json" }, { path: "." }],
    }),
    "web/tsconfig.app.json": paths("./app/*", { include: ["app"] }),
    "web/app/util.ts": "",
    "web/app/page.ts": "",
    // One that cannot be read is as good as none.
    "lost/tsconfig.json": json({ extends: "./gone.json" }),
    "lost/a.ts": "",
  })
  assert.equal(to("packages/one/src/a.ts", "@/util"), "src/util.ts")
  assert.equal(to("web/app/page.ts", "@/util"), "web/app/util.ts")
  assert.equal(to("lost/a.ts", "@/util"), "src/util.ts")
})

test("packages of the workspace are files, others are outside", async (t) => {
  const { to, root } = await resolver(t, {
    "a.ts": "",
    // The condition a repository uses to go to its own sources.
    "tsconfig.json": json({ compilerOptions: { customConditions: ["source"] } }),
    "packages/core/package.json": json({
      name: "@acme/core",
      exports: {
        ".": "./src/index.ts",
        "./deep": "./src/deep.ts",
        "./built": { source: "./src/deep.ts", types: "./dist/deep.d.ts" },
      },
    }),
    "packages/core/src/index.ts": "",
    "packages/core/src/deep.ts": "",
    "node_modules/left/package.json": json({ name: "left", main: "index.js" }),
    "node_modules/left/index.js": "",
  })
  await fsp.mkdir(path.join(root, "node_modules/@acme"))
  await fsp.symlink(
    path.join(root, "packages/core"),
    path.join(root, "node_modules/@acme/core"),
    "dir"
  )
  for (const [specifier, target] of [
    ["@acme/core", "packages/core/src/index.ts"],
    ["@acme/core/deep", "packages/core/src/deep.ts"],
    ["@acme/core/built", "packages/core/src/deep.ts"],
    ["left", "(outside)"],
    ["not-installed", "(outside)"],
    ["node:fs", "(outside)"],
    ["fs", "(outside)"],
    ["#internal", "(missing)"],
  ] as const)
    assert.equal(to("a.ts", specifier), target, specifier)
})

test("an answer holds until the files are said to have changed", async (t) => {
  const { to, root, refresh } = await resolver(t, { "a.ts": "", "tsconfig.json": "{}" })
  assert.equal(to("a.ts", "./b"), "(missing)")
  assert.equal(to("a.ts", "~/b"), "(missing)")
  await writeFiles(root, {
    "b.ts": "",
    "tsconfig.json": json({ compilerOptions: { paths: { "~/*": ["./*"] } } }),
  })
  assert.equal(to("a.ts", "./b"), "(missing)")
  refresh()
  assert.equal(to("a.ts", "./b"), "b.ts")
  assert.equal(to("a.ts", "~/b"), "b.ts")
})

test("Python and Rust modules are matched by path, and only when one file fits", async (t) => {
  const { to } = await resolver(t, {
    "app/main.py": "",
    "app/util.py": "",
    "app/sub/__init__.py": "",
    "app/sub/deep.py": "",
    "one/same.py": "",
    "two/same.py": "",
    "core/src/lib.rs": "",
    "core/src/foo.rs": "",
    "core/src/bar/mod.rs": "",
    "other/src/foo.rs": "",
  })
  for (const [from, specifier, target] of [
    ["app/main.py", ".util", "app/util.py"],
    ["app/main.py", ".sub", "app/sub/__init__.py"],
    ["app/sub/deep.py", "..util", "app/util.py"],
    ["app/main.py", ".gone", "(missing)"],
    ["app/main.py", "app.util", "app/util.py"],
    ["app/main.py", "same", "(missing)"],
    ["app/main.py", "requests", "(outside)"],
    ["core/src/lib.rs", "crate::foo", "core/src/foo.rs"],
    ["core/src/lib.rs", "crate::bar", "core/src/bar/mod.rs"],
    ["core/src/lib.rs", "crate::gone", "(missing)"],
    ["core/src/lib.rs", "serde::Serialize", "(outside)"],
  ] as const)
    assert.equal(to(from, specifier), target, `${specifier} in ${from}`)
})
