// Release gate: the npm package is built on one runner but installed on every
// platform, so `cli/dist/native/` must hold the native files of all of them.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { missingPublishedHosts, unmarkedPublishedHosts } from "./native-host-files.mjs"

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../cli/dist")
const missing = missingPublishedHosts(outDir, (file) => fs.existsSync(file))
if (missing.length > 0) {
  console.error(`the npm package would lack native files:\n  ${missing.join("\n  ")}`)
  process.exit(1)
}
const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "../package.json"), "utf8"))
const unmarked = unmarkedPublishedHosts(manifest)
if (unmarked.length > 0) {
  console.error(`publishConfig.executableFiles lacks native helpers:\n  ${unmarked.join("\n  ")}`)
  process.exit(1)
}
console.log("native files of every published platform are present")
