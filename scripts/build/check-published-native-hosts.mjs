// Release gate: the npm package is built on one runner but installed on every
// platform, so `cli/dist/native/` must hold the helpers of all of them.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { missingPublishedHosts } from "./native-host-files.mjs"

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../cli/dist")
const missing = missingPublishedHosts(outDir, (file) => fs.existsSync(file))
if (missing.length > 0) {
  console.error(`the npm package would lack native helpers:\n  ${missing.join("\n  ")}`)
  process.exit(1)
}
console.log("native helpers of every published platform are present")
