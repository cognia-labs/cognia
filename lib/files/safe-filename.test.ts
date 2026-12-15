import { safeFilename } from "./safe-filename"

describe("lib/files/safe-filename", () => {
  it("sanitizes reserved characters, bidi controls, relative dots, and Windows device names", () => {
    expect(safeFilename("设计 / 方案: v2?", "x")).toBe("设计 _ 方案_ v2_")
    expect(safeFilename("invoice\u202Etxt.exe", "x")).toBe("invoicetxt.exe")
    expect(safeFilename(".", "file")).toBe("file")
    expect(safeFilename("..", "file")).toBe("file")
    expect(safeFilename("CON.xlsx", "file")).toBe("_CON.xlsx")
  })
})
