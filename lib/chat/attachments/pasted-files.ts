/**
 * The files on a clipboard, and whether the text beside them is the person's
 * own. A copied file usually brings its name (or path, or file URL) along as
 * text; any other text was copied with it and must still reach the box.
 */

export interface PastedFiles {
  files: File[]
  text: string
  /** There are files, and the text holds a line that names none of them. */
  independentText: boolean
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function readPastedFiles(data: Pick<DataTransfer, "items" | "getData">): PastedFiles {
  const files: File[] = []
  for (const item of data.items) {
    if (item.kind !== "file") continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  const text = data.getData("text") ?? ""
  const namesFile = (line: string) =>
    files.some(({ name }) => {
      if (!name) return false
      const decoded = safeDecode(line)
      return decoded === name || decoded.endsWith(`/${name}`) || decoded.endsWith(`\\${name}`)
    })
  const independentText =
    files.length > 0 &&
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .some((line) => line.length > 0 && !namesFile(line))
  return { files, text, independentText }
}
