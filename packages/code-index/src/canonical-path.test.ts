import test from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import path from "node:path"

import { canonicalPath } from "./canonical-path.ts"
import { tmpRepo } from "./test-support.ts"

test("links are resolved, and what is missing keeps its name below what exists", async (t) => {
  const root = await tmpRepo(t, { "real/a.ts": "" })
  await fsp.symlink(path.join(root, "real"), path.join(root, "linked"))
  assert.equal(canonicalPath(path.join(root, "linked/a.ts")), path.join(root, "real/a.ts"))
  assert.equal(
    canonicalPath(path.join(root, "linked/gone/b.ts")),
    path.join(root, "real/gone/b.ts")
  )
})
