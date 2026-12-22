import { readPastedFiles } from "./pasted-files"

const file = { name: "my report.pdf" } as File
const clipboard = (text: string, files: (File | null)[] = [file]) =>
  ({
    items: [
      { kind: "string", getAsFile: () => null },
      ...files.map((entry) => ({ kind: "file", getAsFile: () => entry })),
    ],
    getData: () => text,
  }) as unknown as DataTransfer

describe("readPastedFiles", () => {
  it.each(["", "my report.pdf", "/Users/me/my report.pdf", "file:///tmp/my%20report.pdf\n"])(
    "reads %j beside a file as the file's own name",
    (text) => {
      expect(readPastedFiles(clipboard(text))).toEqual({
        files: [file],
        text,
        independentText: false,
      })
    }
  )

  it("keeps text the person copied with the file", () => {
    expect(readPastedFiles(clipboard("my report.pdf\n100% mine")).independentText).toBe(true)
  })

  it("claims nothing for a text-only paste or an unreadable file", () => {
    expect(readPastedFiles(clipboard("words", [null]))).toEqual({
      files: [],
      text: "words",
      independentText: false,
    })
  })
})
