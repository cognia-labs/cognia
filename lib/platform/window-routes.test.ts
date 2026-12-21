import { readdirSync, readFileSync } from "node:fs"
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

// The pet card (ADR-0273 §4): its route is served, a capability grants the
// window exactly what it uses, and the native side builds the window that
// loads it (`open_pet_card` in `src-tauri/src/pet_window/card.rs`).
it("serves the pet card route to the native window that opens it", () => {
  expect(WINDOW_ROUTE_PREFIXES).toContain("/pet-card")
  const capability = JSON.parse(
    readFileSync(join(process.cwd(), "src-tauri/capabilities/pet-card.json"), "utf8")
  ) as { windows: string[] }
  expect(capability.windows).toEqual(["pet-card"])
  const card = readFileSync(join(process.cwd(), "src-tauri/src/pet_window/card.rs"), "utf8")
  expect(card).toContain('WebviewUrl::App("pet-card".into())')
  const registered = rustSources(join(process.cwd(), "src-tauri/src")).some((path) =>
    /pet_window::card::open_pet_card/.test(readFileSync(path, "utf8"))
  )
  expect(registered).toBe(true)
})
