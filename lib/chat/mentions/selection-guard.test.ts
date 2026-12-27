import { isContextSelectionRef } from "./selection-guard"

const base = {
  title: "Sprint planning",
  snapshot: "snapshot body",
  comment: "",
}

describe("isContextSelectionRef", () => {
  it("rejects non-objects and entries missing the shared fields", () => {
    for (const value of [null, undefined, 0, "chip", [], { kind: "entity" }, { ...base }]) {
      expect(isContextSelectionRef(value)).toBe(false)
    }
  })

  it("rejects an unknown kind outright", () => {
    expect(isContextSelectionRef({ ...base, kind: "hologram" })).toBe(false)
  })

  it("accepts an entity selection and keeps its extra fields", () => {
    const selection = {
      ...base,
      kind: "entity",
      entityKind: "session",
      entityId: "sess_1",
      capturedAt: 1720000000000,
      fingerprint: "v3",
      // A field a NEWER build could have written: passes through untouched.
      futureField: { anything: true },
    }
    expect(isContextSelectionRef(selection)).toBe(true)
  })

  it.each([
    ["memory"],
    ["issue"],
    ["plan"],
    ["session"],
    ["message"],
    ["prompt"],
    ["result"],
    ["artifact"],
    ["teammate"],
  ])("accepts entityKind %s", (entityKind) => {
    expect(
      isContextSelectionRef({
        ...base,
        kind: "entity",
        entityKind,
        entityId: "id_1",
        capturedAt: 1,
      })
    ).toBe(true)
  })

  it("rejects an entity whose entityKind is not a known noun", () => {
    expect(
      isContextSelectionRef({
        ...base,
        kind: "entity",
        entityKind: "quasar",
        entityId: "id_1",
        capturedAt: 1,
      })
    ).toBe(false)
  })

  it("rejects an entity missing entityId or capturedAt", () => {
    expect(
      isContextSelectionRef({ ...base, kind: "entity", entityKind: "session", capturedAt: 1 })
    ).toBe(false)
    expect(
      isContextSelectionRef({
        ...base,
        kind: "entity",
        entityKind: "session",
        entityId: "s",
        capturedAt: "now",
      })
    ).toBe(false)
  })

  it("checks each non-entity variant's discriminant fields", () => {
    expect(
      isContextSelectionRef({
        ...base,
        kind: "artifact",
        artifactId: "a1",
        range: { startLine: 1, endLine: 4 },
      })
    ).toBe(true)
    expect(isContextSelectionRef({ ...base, kind: "artifact", artifactId: "a1" })).toBe(false)

    expect(isContextSelectionRef({ ...base, kind: "file", relPath: "src/x.ts" })).toBe(true)
    expect(isContextSelectionRef({ ...base, kind: "file" })).toBe(false)

    expect(isContextSelectionRef({ ...base, kind: "comment" })).toBe(true)

    expect(isContextSelectionRef({ ...base, kind: "web", url: "https://x" })).toBe(true)
    expect(isContextSelectionRef({ ...base, kind: "web" })).toBe(false)

    expect(
      isContextSelectionRef({
        ...base,
        kind: "external",
        candidateId: "c1",
        sourceApp: "Notes",
        origin: "clipboard",
        truncated: false,
      })
    ).toBe(true)
    expect(
      isContextSelectionRef({
        ...base,
        kind: "external",
        candidateId: "c1",
        sourceApp: "Notes",
        origin: "mind-control",
        truncated: false,
      })
    ).toBe(false)
    const external = {
      ...base,
      kind: "external",
      candidateId: "c1",
      sourceApp: "Notes",
      origin: "accessibility",
      truncated: false,
    }
    expect(isContextSelectionRef({ ...external, generated: { by: "Cognia" } })).toBe(true)
    expect(isContextSelectionRef({ ...external, generated: "Cognia" })).toBe(false)

    expect(
      isContextSelectionRef({ ...base, kind: "plugin", pluginId: "p1", sourceLabel: "L" })
    ).toBe(true)
    expect(isContextSelectionRef({ ...base, kind: "plugin", pluginId: "p1" })).toBe(false)
  })

  describe("a pinned desktop control", () => {
    const reference = {
      platform: "windows",
      app: { pid: 7, processName: "notepad.exe" },
      window: { className: "Notepad" },
      isWindow: false,
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      locator: "uia1:abc",
      fingerprint: "6f131ffc4056fe1b",
      capturedAt: 1,
    }

    it("is accepted with everything needed to find it again", () => {
      expect(
        isContextSelectionRef({ ...base, kind: "desktopElement", referenceId: "r1", reference })
      ).toBe(true)
    })

    it.each([
      ["no reference id", { referenceId: undefined }],
      ["no locator", { reference: { ...reference, locator: "" } }],
      ["no fingerprint", { reference: { ...reference, fingerprint: "" } }],
      ["a platform the picker never ran on", { reference: { ...reference, platform: "linux" } }],
      ["no bounds", { reference: { ...reference, bounds: { x: 0 } } }],
      ["no process id", { reference: { ...reference, app: { name: "Notepad" } } }],
    ])("reads as absent with %s", (_label, override) => {
      expect(
        isContextSelectionRef({
          ...base,
          kind: "desktopElement",
          referenceId: "r1",
          reference,
          ...override,
        })
      ).toBe(false)
    })
  })
})
