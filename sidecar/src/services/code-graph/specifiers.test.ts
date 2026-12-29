import test from "node:test"
import assert from "node:assert/strict"

import { fileTails, isResolutionConfig, specifierTail } from "./specifiers.ts"

test("the files that decide how imports resolve", () => {
  for (const yes of [
    "package.json",
    "packages/a/package.json",
    "tsconfig.json",
    "tsconfig.build.json",
    "app/jsconfig.json",
    "pnpm-workspace.yaml",
  ])
    assert.equal(isResolutionConfig(yes), true, yes)
  for (const no of ["my-package.json", "tsconfig.ts", "package-lock.json", "a/config.json"])
    assert.equal(isResolutionConfig(no), false, no)
})

test("a specifier's tail is the name its file can have", () => {
  for (const [specifier, tail] of [
    ["./util", "util"],
    ["./util.js", "util"],
    ["./types.d.ts", "types"],
    ["./a.test", "a.test"],
    ["./worker.ts?worker", "worker"],
    ["@scope/pkg", "pkg"],
    ["..", ""],
    [".", ""],
    [".base", "base"],
    ["crate::foo::bar", "bar"],
  ] as const)
    assert.equal(specifierTail(specifier), tail, specifier)
})

test("every import that can mean a file has one of the file's tails", () => {
  for (const [file, specifiers] of [
    ["src/util.ts", ["./util", "../src/util.js", "@/src/util.ts"]],
    ["src/types.d.ts", ["./types", "./types.d.ts"]],
    ["src/store/index.ts", ["./store", "@/src/store/index", ".", ".."]],
    ["packages/core/src/index.ts", ["@acme/core", "../core"]],
    ["pkg/mod/__init__.py", ["pkg.mod"].map((it) => it.replace(".", "/")).concat(".mod")],
    ["src/foo/mod.rs", ["crate::foo"]],
  ] as const) {
    const { nearest, farther } = fileTails(file)
    for (const specifier of specifiers)
      assert.ok(
        [...nearest, ...farther].includes(specifierTail(specifier)),
        `${specifier} → ${file}`
      )
  }
})
