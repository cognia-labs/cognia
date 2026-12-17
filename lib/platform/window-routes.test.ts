import { readdirSync } from "node:fs"
import { join } from "node:path"
import { WINDOW_ROUTE_PREFIXES } from "./window-routes"

it("covers every secondary window directory without bypassing ordinary routes", () => {
  const folders = readdirSync(join(process.cwd(), "app/(window)"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`)
    .sort()
  expect([...WINDOW_ROUTE_PREFIXES].sort()).toEqual(folders)
})
