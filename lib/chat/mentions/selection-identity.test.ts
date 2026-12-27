import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import { contextSelectionIdentity, contextSelectionVersion } from "./selection-identity"

const entity = (over: Partial<Extract<ContextSelectionRef, { kind: "entity" }>> = {}) =>
  ({
    kind: "entity",
    entityKind: "issue",
    entityId: "i1",
    title: "Bug",
    snapshot: "body",
    comment: "",
    capturedAt: 1,
    ...over,
  }) as ContextSelectionRef

describe("contextSelectionIdentity", () => {
  it("treats a re-staged record as the same reference whatever its snapshot", () => {
    expect(contextSelectionIdentity(entity())).toBe(
      contextSelectionIdentity(entity({ snapshot: "newer body", capturedAt: 9 }))
    )
  })

  it("separates records, kinds, and combined references", () => {
    const ids = new Set([
      contextSelectionIdentity(entity()),
      contextSelectionIdentity(entity({ entityId: "i2" })),
      contextSelectionIdentity(entity({ entityKind: "plan" })),
      contextSelectionIdentity(
        entity({
          entityKind: "message",
          entityId: "s#a",
          members: [
            { entityId: "s#a", title: "a" },
            { entityId: "s#b", title: "b" },
          ],
        })
      ),
      contextSelectionIdentity(entity({ entityKind: "message", entityId: "s#a" })),
    ])
    expect(ids.size).toBe(5)
  })

  it("keeps two selections inside one message, and a quote and its summary, apart", () => {
    const excerpt = (over: Partial<Extract<ContextSelectionRef, { kind: "entity" }>>) =>
      contextSelectionIdentity(entity({ entityKind: "message", entityId: "s#a", ...over }))
    const quoteA = excerpt({
      snapshot: "first part",
      excerpt: { derivation: "quote", quote: "first part" },
    })
    const quoteB = excerpt({
      snapshot: "second part",
      excerpt: { derivation: "quote", quote: "second part" },
    })
    const summaryA = excerpt({
      snapshot: "a summary",
      excerpt: { derivation: "summary", quote: "first part" },
    })
    const whole = excerpt({})
    expect(new Set([quoteA, quoteB, summaryA, whole]).size).toBe(4)
  })

  it("keys a derived excerpt by what was selected, not by the regenerated text", () => {
    const summary = (snapshot: string) =>
      contextSelectionIdentity(
        entity({
          entityKind: "message",
          entityId: "s#a",
          snapshot,
          excerpt: { derivation: "summary", quote: "the selected text" },
        })
      )
    expect(summary("one wording")).toBe(summary("another wording"))
  })

  it("keeps translations into different languages apart", () => {
    const translation = (language: string) =>
      contextSelectionIdentity(
        entity({
          entityKind: "message",
          entityId: "s#a",
          snapshot: "x",
          excerpt: { derivation: "translation", quote: "hello", language },
        })
      )
    expect(translation("fr")).not.toBe(translation("de"))
  })

  it("keeps two ranges of one file, and two excerpts of one page, apart", () => {
    const file = (startLine: number) =>
      contextSelectionIdentity({
        kind: "file",
        relPath: "a.ts",
        title: "a.ts",
        snapshot: "x",
        comment: "",
        range: { startLine, endLine: startLine + 2 },
      })
    expect(file(1)).not.toBe(file(10))

    const web = (snapshot: string) =>
      contextSelectionIdentity({
        kind: "web",
        url: "https://x.dev",
        title: "X",
        snapshot,
        comment: "",
      })
    expect(web("first paragraph")).not.toBe(web("second paragraph"))
    expect(web("same")).toBe(web("same"))
  })

  // Two words on one line, the line's diagnostic and its diff all replaced each
  // other in the composer (ED01).
  it("keeps parts of one line, its diagnostics and its diff apart, and refreshes each", () => {
    type FileRef = Extract<ContextSelectionRef, { kind: "file" }>
    const file = (over: Partial<FileRef>, snapshot = "x") =>
      contextSelectionIdentity({
        kind: "file",
        relPath: "a.ts",
        title: "a.ts",
        snapshot,
        comment: "",
        ...over,
      })
    const columns = (startColumn: number, endColumn: number) => ({
      range: { startLine: 3, endLine: 3, startColumn, endColumn },
    })
    const refs: Partial<FileRef>[] = [
      {},
      { range: { startLine: 3, endLine: 3 } },
      columns(1, 5),
      columns(7, 9),
      { ...columns(1, 5), subject: { kind: "diagnostic", id: "error:ts:unused" } },
      { ...columns(1, 5), subject: { kind: "diagnostic", id: "error:ts:no such name" } },
      { subject: { kind: "diagnostic" } },
      { subject: { kind: "diff" } },
      { range: { startLine: 3, endLine: 3 }, subject: { kind: "diff" } },
    ]
    expect(new Set(refs.map((ref) => file(ref))).size).toBe(refs.length)
    for (const ref of refs) expect(file(ref, "newer text")).toBe(file(ref))
  })

  it("keeps the identity of a chip saved before ranges had columns", () => {
    const saved = {
      kind: "file",
      relPath: "a.ts",
      title: "a.ts",
      snapshot: "x",
      comment: "",
    } as const
    expect(contextSelectionIdentity({ ...saved, range: { startLine: 1, endLine: 3 } })).toBe(
      "file:a.ts:1-3"
    )
    expect(contextSelectionIdentity(saved)).toBe("file:a.ts:whole")
  })

  it("keys an external capture by its native candidate id", () => {
    const external = (candidateId: string) =>
      contextSelectionIdentity({
        kind: "external",
        candidateId,
        sourceApp: "Safari",
        origin: "accessibility",
        truncated: false,
        title: "t",
        snapshot: "s",
        comment: "",
      })
    expect(external("c1")).toBe(external("c1"))
    expect(external("c1")).not.toBe(external("c2"))
  })

  it("keys a pinned desktop control by what finds it, not by the pick", () => {
    const pinned = (referenceId: string, locator: string, fingerprint = "6f131ffc4056fe1b") =>
      contextSelectionIdentity({
        kind: "desktopElement",
        referenceId,
        reference: {
          platform: "macos",
          app: { pid: 42, name: "Mail" },
          window: {},
          isWindow: false,
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          locator,
          fingerprint,
          capturedAt: 1,
        },
        title: "Send — Mail",
        snapshot: "s",
        comment: "",
      })
    // The same control picked twice is one chip.
    expect(pinned("r1", "ael1:a")).toBe(pinned("r2", "ael1:a"))
    expect(pinned("r1", "ael1:a")).not.toBe(pinned("r1", "ael1:b"))
    expect(pinned("r1", "ael1:a")).not.toBe(pinned("r1", "ael1:a", "0000000000000000"))
  })
})

describe("contextSelectionVersion", () => {
  const chip = {
    kind: "entity",
    entityKind: "memory",
    entityId: "mem-1",
    title: "Prefers pnpm",
    snapshot: "prefers pnpm",
    comment: "",
    capturedAt: 1,
  } as ContextSelectionRef

  // C03: identity is what re-picking refreshes in place, so it cannot tell the
  // chip that was sent from the newer one staged while it was delivered.
  it("tells a re-picked chip from the one it replaced", () => {
    const repicked = {
      ...chip,
      snapshot: "prefers pnpm, always",
      capturedAt: 2,
    } as ContextSelectionRef
    expect(contextSelectionIdentity(repicked)).toBe(contextSelectionIdentity(chip))
    expect(contextSelectionVersion(repicked)).not.toBe(contextSelectionVersion(chip))
  })

  it("moves with the user's comment", () => {
    expect(contextSelectionVersion({ ...chip, comment: "why?" } as ContextSelectionRef)).not.toBe(
      contextSelectionVersion(chip)
    )
  })

  // The freshness pass rewrites the flag on its own; a chip re-checked while
  // the send was in flight is still the chip that went.
  it("ignores the stale flag", () => {
    expect(contextSelectionVersion({ ...chip, stale: true } as ContextSelectionRef)).toBe(
      contextSelectionVersion(chip)
    )
  })

  it("never matches a different record", () => {
    expect(contextSelectionVersion({ ...chip, entityId: "mem-2" } as ContextSelectionRef)).not.toBe(
      contextSelectionVersion(chip)
    )
  })
})
