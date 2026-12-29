import {
  PACKAGE_MANAGERS,
  programsFor,
  unmetPrograms,
  validateProgramConditions,
} from "./program-requirements"

function codes(requires: Record<string, unknown>): string[] {
  const found: string[] = []
  validateProgramConditions(requires, (field, code) =>
    found.push(`${field} ${code.replace("manifest.requires.", "")}`)
  )
  return found
}

const features = [{ id: "android", label: "Android" }]

describe("validateProgramConditions", () => {
  it("accepts platforms, alternatives, features and packages", () => {
    expect(
      codes({
        features,
        binaries: [
          { name: "xcrun", platforms: ["macos"] },
          { name: "docker", anyOf: "runtime" },
          { name: "podman", anyOf: "runtime", packages: { apt: "podman", dnf: "podman" } },
          {
            name: "adb",
            features: ["android"],
            packages: { homebrewCask: "android-platform-tools", winget: "Google.PlatformTools" },
          },
          { name: "serve", packages: { npm: "@acme/serve" } },
        ],
      })
    ).toEqual([])
  })

  it("leaves a manifest without conditions alone", () => {
    expect(codes({ binaries: [{ name: "git" }] })).toEqual([])
    expect(codes({})).toEqual([])
  })

  it.each([[[]], [["darwin"]], ["macos"]])("refuses the platforms %j", (platforms) => {
    expect(codes({ binaries: [{ name: "git", platforms }] })).toEqual([
      "requires.binaries[0].platforms binaries.platforms.invalid",
    ])
  })

  it("refuses a feature that is not declared, and a feature declared twice", () => {
    expect(codes({ features, binaries: [{ name: "adb", features: ["ios"] }] })).toEqual([
      "requires.binaries[0].features binaries.features.invalid",
    ])
    expect(codes({ features: [...features, ...features] })).toEqual([
      "requires.features[1].id features.id.duplicate",
    ])
    expect(codes({ features: [{ id: "x" }] })).toEqual([
      "requires.features[0] features.entry.invalid",
    ])
  })

  it("refuses alternatives that are not needed under the same conditions", () => {
    expect(
      codes({
        features,
        binaries: [
          { name: "docker", anyOf: "runtime" },
          { name: "podman", anyOf: "runtime", features: ["android"] },
          { name: "nerdctl", anyOf: "runtime", optional: true },
        ],
      })
    ).toEqual([
      "requires.binaries[1].anyOf binaries.anyOf.mixed",
      "requires.binaries[2].anyOf binaries.anyOf.mixed",
    ])
  })

  // The name ends up in a command that runs in the user's terminal.
  it.each([
    ["homebrew", "--HEAD"],
    ["homebrew", "acme/tap/tool"],
    ["homebrew", "ffmpeg; rm -rf ~"],
    ["homebrewCask", "$(id)"],
    ["winget", "Acme.Tool --override x"],
    ["apt", "./local.deb"],
    ["dnf", "https://example.com/tool.rpm"],
    ["npm", "git+https://example.com/x.git"],
    ["npm", "tool@1.0.0"],
    ["npm", "@acme/../x"],
    ["npm", "a`id`"],
    ["npm", "tool\nid"],
    ["npm", 5],
  ])("refuses the %s package %j", (manager, name) => {
    expect(codes({ binaries: [{ name: "tool", packages: { [manager]: name } }] })).toEqual([
      `requires.binaries[0].packages.${manager} binaries.packages.name.invalid`,
    ])
  })

  it.each(["curl", "constructor", "__proto__x"])("refuses the package manager %s", (manager) => {
    expect(codes({ binaries: [{ name: "tool", packages: { [manager]: "x" } }] })).toEqual([
      `requires.binaries[0].packages.${manager} binaries.packages.unknown`,
    ])
  })
})

describe("PACKAGE_MANAGERS", () => {
  it("composes one install command per manager", () => {
    expect(
      Object.fromEntries(
        Object.entries(PACKAGE_MANAGERS).map(([name, { command }]) => [name, command("tool")])
      )
    ).toEqual({
      homebrew: "brew install tool",
      homebrewCask: "brew install --cask tool",
      winget: "winget install --exact --id tool",
      apt: "sudo apt-get install tool",
      dnf: "sudo dnf install tool",
      npm: "npm install --global tool",
    })
  })
})

describe("programsFor", () => {
  it("leaves out programs of other systems and optional ones", () => {
    const binaries = [
      { name: "git" },
      { name: "xcrun", platforms: ["macos" as const] },
      { name: "adb", platforms: ["linux" as const, "windows" as const] },
      { name: "gh", optional: true },
    ]
    const names = (platform: string) =>
      programsFor({ requires: { binaries } }, platform).map(({ name }) => name)
    expect(names("macos")).toEqual(["git", "xcrun"])
    expect(names("windows")).toEqual(["git", "adb"])
    expect(names("unknown")).toEqual(["git"])
    expect(programsFor({}, "macos")).toEqual([])
  })
})

describe("unmetPrograms", () => {
  const programs = [
    { name: "git" },
    { name: "docker", anyOf: "runtime" },
    { name: "podman", anyOf: "runtime" },
  ]
  const missing = (...present: string[]) =>
    unmetPrograms(programs, ({ name }) => present.includes(name)).map(({ name }) => name)

  it("asks for one program of a group, and lists all while none is there", () => {
    expect(missing()).toEqual(["git", "docker", "podman"])
    expect(missing("podman")).toEqual(["git"])
    expect(missing("git")).toEqual(["docker", "podman"])
    expect(missing("git", "docker", "podman")).toEqual([])
  })
})
