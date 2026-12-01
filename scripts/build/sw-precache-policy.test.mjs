import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("next.config.ts excludes both public/plugins and public/_cognia from Serwist precache", () => {
  const nextConfig = fs.readFileSync(path.join(root, "next.config.ts"), "utf8")
  assert.match(nextConfig, /PRECACHE_EXCLUDED_PUBLIC_DIRS\s*=\s*\[\s*"plugins"\s*,\s*"_cognia"\s*\]/)
  assert.doesNotMatch(nextConfig, /"!\(plugins\)\/\*\*\/\*"/)
  assert.match(nextConfig, /globPublicPatterns:\s*PRECACHE_PUBLIC_PATTERNS/)
})

test("app/sw.ts provides bounded runtime caching for builtin plugins, icons, and mirrors", () => {
  const swSource = fs.readFileSync(path.join(root, "app/sw.ts"), "utf8")
  assert.match(swSource, /\/_cognia\/builtin-plugins\//)
  assert.match(swSource, /new CacheFirst\(/)
  assert.match(swSource, /\/_cognia\/plugin-icons\//)
  assert.match(swSource, /\/plugins\//)
})
