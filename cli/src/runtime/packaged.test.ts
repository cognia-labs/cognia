/**
 * @jest-environment node
 */
import { isPackaged } from "./packaged"

describe("isPackaged", () => {
  it("recognises a Bun standalone executable", () => {
    expect(isPackaged({ bunStandalone: true })).toBe(true)
    expect(isPackaged({ bunStandalone: false })).toBe(false)
  })

  it("recognises a pkg snapshot", () => {
    expect(isPackaged({ pkg: {} })).toBe(true)
  })

  it("reports a plain Node process as not packaged", () => {
    expect(isPackaged()).toBe(false)
  })
})
