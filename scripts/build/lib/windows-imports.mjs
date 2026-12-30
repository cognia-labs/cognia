// Which DLLs a Windows program asks the loader for, read from the file itself, so
// a build on any platform can check a program made on another one.

import fs from "node:fs"
import path from "node:path"

/** Index of each import table in the optional header, and where its entries name the DLL. */
const IMPORT_TABLES = [
  { directory: 1, entrySize: 20, nameOffset: 12 },
  // Delay-loaded DLLs are looked up at the first call instead of at startup.
  { directory: 13, entrySize: 32, nameOffset: 4 },
]

/** The Visual C++ runtime, which Windows does not include. The Universal CRT is not part of it. */
const VISUAL_CPP_RUNTIME = /^(?:vcruntime|msvcp|vccorlib|concrt|vcomp)\d/i

function isWindowsProgram(program) {
  const pe = program.length > 0x40 ? program.readUInt32LE(0x3c) : 0
  return program.toString("latin1", 0, 2) === "MZ" && program.toString("latin1", pe, pe + 4) === "PE\0\0"
}

/** DLL names in the import tables of a PE file, in file order. */
export function importedLibraries(program) {
  if (!isWindowsProgram(program)) throw new Error("not a Windows program")
  const pe = program.readUInt32LE(0x3c)
  const sectionCount = program.readUInt16LE(pe + 6)
  const optionalHeader = pe + 24
  const sections = optionalHeader + program.readUInt16LE(pe + 20)
  // PE32+ widens four fields in front of the directories.
  const directories = optionalHeader + (program.readUInt16LE(optionalHeader) === 0x20b ? 112 : 96)
  const directoryCount = program.readUInt32LE(directories - 4)

  const fileOffset = (address) => {
    for (let index = 0; index < sectionCount; index += 1) {
      const section = sections + index * 40
      const start = program.readUInt32LE(section + 12)
      const size = program.readUInt32LE(section + 16)
      if (address >= start && address < start + size) {
        return address - start + program.readUInt32LE(section + 20)
      }
    }
    throw new Error(`address 0x${address.toString(16)} is in no section`)
  }

  const names = []
  for (const { directory, entrySize, nameOffset } of IMPORT_TABLES) {
    const table = directory < directoryCount ? program.readUInt32LE(directories + directory * 8) : 0
    if (table === 0) continue
    for (let entry = fileOffset(table); ; entry += entrySize) {
      const name = program.readUInt32LE(entry + nameOffset)
      if (name === 0) break
      const start = fileOffset(name)
      names.push(program.toString("latin1", start, program.indexOf(0, start)))
    }
  }
  return names
}

/** The DLLs a program needs that only the Visual C++ Redistributable installs. */
export function visualCppRuntimeLibraries(program) {
  return importedLibraries(program).filter((name) => VISUAL_CPP_RUNTIME.test(name))
}

/**
 * The Windows programs among `files` that need a Visual C++ runtime DLL which is not
 * in their own directory, with the names of those DLLs. Everything else the loader
 * searches belongs to the user's machine.
 */
export function programsWithoutRuntime(files) {
  const present = new Set(files.map((file) => file.toLowerCase()))
  return files.flatMap((file) => {
    if (!/\.(?:exe|dll|node)$/i.test(file)) return []
    const program = fs.readFileSync(file)
    // Packages carry addons for other platforms under the same `.node` name.
    if (!isWindowsProgram(program)) return []
    const libraries = visualCppRuntimeLibraries(program).filter(
      (name) => !present.has(path.join(path.dirname(file), name).toLowerCase())
    )
    return libraries.length > 0 ? [{ file, libraries }] : []
  })
}
