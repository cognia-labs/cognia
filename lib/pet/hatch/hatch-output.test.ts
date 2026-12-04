import { findHatchOutput } from "./hatch-output"

describe("findHatchOutput", () => {
  it("finds the pair an agent reports in code spans", () => {
    const text = [
      "Done. The pet passed every QA gate.",
      "- Manifest: `/Users/ada/.codex/pets/clay-fox/pet.json`",
      "- Atlas: `/Users/ada/.codex/pets/clay-fox/spritesheet.webp`",
    ].join("\n")
    expect(findHatchOutput(text)).toEqual({
      dir: "/Users/ada/.codex/pets/clay-fox",
      manifestName: "pet.json",
      atlasName: "spritesheet.webp",
    })
  })

  it("finds bare paths, markdown links and file URLs, without trailing punctuation", () => {
    expect(
      findHatchOutput("Wrote /tmp/out/pet.json and [the atlas](/tmp/out/spritesheet.png).")
    ).toEqual({ dir: "/tmp/out", manifestName: "pet.json", atlasName: "spritesheet.png" })
    expect(
      findHatchOutput("file:///tmp/my%20pet/pet.json, file:///tmp/my%20pet/spritesheet.webp")
    ).toMatchObject({ dir: "/tmp/my pet" })
  })

  it("reads Windows paths", () => {
    expect(
      findHatchOutput(
        "`C:\\Users\\ada\\pets\\fox\\pet.json` `C:\\Users\\ada\\pets\\fox\\spritesheet.webp`"
      )
    ).toEqual({
      dir: "C:\\Users\\ada\\pets\\fox",
      manifestName: "pet.json",
      atlasName: "spritesheet.webp",
    })
  })

  it("needs both files in one directory", () => {
    expect(findHatchOutput("`/a/pet.json` and `/b/spritesheet.webp`")).toBeNull()
    expect(findHatchOutput("only `/a/spritesheet.webp`")).toBeNull()
    expect(findHatchOutput("relative `out/pet.json` `out/spritesheet.webp`")).toBeNull()
    expect(findHatchOutput("`/a/pet.json` `/a/sprites.webp`")).toBeNull()
    expect(
      findHatchOutput("See https://example.com/pet.json and https://example.com/spritesheet.webp")
    ).toBeNull()
    expect(findHatchOutput("")).toBeNull()
  })

  it("takes the last pair named, the agent's final report", () => {
    const text = [
      "Draft in `/tmp/draft/pet.json` with `/tmp/draft/spritesheet.webp`.",
      "Final files: `/home/ada/pets/fox/pet.json`, `/home/ada/pets/fox/spritesheet.webp`.",
    ].join("\n")
    expect(findHatchOutput(text)?.dir).toBe("/home/ada/pets/fox")
  })
})
