import { readFileSync } from "node:fs"
import { join } from "node:path"
import { render } from "@testing-library/react"
import { AllowedRootsSyncProvider } from "./allowed-roots-sync-provider.mobile"

describe("AllowedRootsSyncProvider mobile compilation boundary", () => {
  it("preserves children without adding a wrapper", () => {
    const { container } = render(
      <AllowedRootsSyncProvider>
        <main>app</main>
      </AllowedRootsSyncProvider>
    )
    expect(container.innerHTML).toBe("<main>app</main>")
  })

  it("keeps non-mobile runtime dependencies outside the compilation graph", () => {
    const source = readFileSync(join(__dirname, "allowed-roots-sync-provider.mobile.tsx"), "utf8")
    expect(source).not.toMatch(/(?:^import |\bimport\(|\brequire\()/m)
  })
})
