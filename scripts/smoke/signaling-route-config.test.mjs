import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const repositoryRoot = new URL("../../", import.meta.url)

// The Worker's production origin allowlist is pinned beside it in
// cognia-labs/cognia-services; the self-host edge routes live here.
test("edge routing sends the signaling endpoint to its service", () => {
  const caddy = readFileSync(new URL("deploy/compose/Caddyfile", repositoryRoot), "utf8")
  const ingress = readFileSync(new URL("deploy/k8s/base/ingress.yaml", repositoryRoot), "utf8")

  assert.match(caddy, /@signaling path \/signaling\*\n/)
  assert.match(ingress, /- path: \/signaling\n/)
})
