import { mediaTypeForFileName } from "./media-type"

describe("mediaTypeForFileName", () => {
  it.each([
    ["report.PDF", "application/pdf"],
    ["photo.jpeg", "image/jpeg"],
    ["notes.md", "text/markdown"],
    ["dir.v2/data.csv", "text/csv"],
    ["C:\\work\\sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ])("%s → %s", (name, type) => {
    expect(mediaTypeForFileName(name)).toBe(type)
  })

  it("falls back to octet-stream for no, a leading-dot or an unknown extension", () => {
    for (const name of ["Makefile", ".bashrc", "archive.unknownext", "dir.v2/README"]) {
      expect(mediaTypeForFileName(name)).toBe("application/octet-stream")
    }
  })
})
