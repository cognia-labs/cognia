import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { WINDOW_ROUTE_PREFIXES } from "./window-routes"

it("covers every secondary window directory without bypassing ordinary routes", () => {
  const folders = readdirSync(join(process.cwd(), "app/(window)"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`)
    .sort()
  expect([...WINDOW_ROUTE_PREFIXES].sort()).toEqual(folders)
})

/** Every Rust source under `dir`, for a text search. */
function rustSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return rustSources(path)
    return entry.name.endsWith(".rs") ? [path] : []
  })
}

// Intentional dormancy (ADR-0273 plan WP4/WP5): the pet card's route, role and
// bridge exist, but the native window that loads `/pet-card` (`open_pet_card`
// and its capability) is built in WP5. Flip this when it lands.
it("serves the pet card route while no native window opens it yet", () => {
  expect(WINDOW_ROUTE_PREFIXES).toContain("/pet-card")
  expect(existsSync(join(process.cwd(), "src-tauri/capabilities/pet-card.json"))).toBe(false)
  const opener = rustSources(join(process.cwd(), "src-tauri/src")).filter((path) =>
    /"pet-card"|open_pet_card/.test(readFileSync(path, "utf8"))
  )
  expect(opener).toEqual([])
})
