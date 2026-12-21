import { errorMessage } from "./error"

describe("errorMessage", () => {
  it("extracts Error.message and stringifies non-Error throwables", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom")
    expect(errorMessage("plain")).toBe("plain")
    expect(errorMessage(404)).toBe("404")
  })
})
