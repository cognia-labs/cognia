/** A PE file with headers, one section and nothing in it but the two import tables. */
export function windowsProgram({ imports = [], delayed = [], wide = true } = {}) {
  const pe = 0x80
  const optionalHeader = pe + 24
  const directories = optionalHeader + (wide ? 112 : 96)
  const sections = directories + 16 * 8
  const raw = 0x400
  const address = 0x2000
  const program = Buffer.alloc(0x1000)
  program.write("MZ", 0, "latin1")
  program.writeUInt32LE(pe, 0x3c)
  program.write("PE\0\0", pe, "latin1")
  program.writeUInt16LE(1, pe + 6)
  program.writeUInt16LE(sections - optionalHeader, pe + 20)
  program.writeUInt16LE(wide ? 0x20b : 0x10b, optionalHeader)
  program.writeUInt32LE(16, directories - 4)
  program.writeUInt32LE(address, sections + 12)
  program.writeUInt32LE(0xc00, sections + 16)
  program.writeUInt32LE(raw, sections + 20)

  // Behind an entry that is all zero, which ends each table.
  let next = raw + 0x400
  const table = (directory, start, entrySize, nameOffset, names) => {
    if (names.length === 0) return
    program.writeUInt32LE(start - raw + address, directories + directory * 8)
    names.forEach((name, index) => {
      program.writeUInt32LE(next - raw + address, start + index * entrySize + nameOffset)
      next += program.write(`${name}\0`, next, "latin1")
    })
  }
  table(1, raw, 20, 12, imports)
  table(13, raw + 0x200, 32, 4, delayed)
  return program
}
