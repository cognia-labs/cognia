import { petPushMetadata, petRowOf, readPetDelivery, readPetPush } from "./pet-turns"

describe("readPetPush", () => {
  it("reads back what the pet wrote", () => {
    expect(readPetPush(petPushMetadata({ kind: "brief", topic: "curling" }))).toEqual({
      kind: "brief",
      topic: "curling",
    })
    expect(readPetPush(petPushMetadata({ kind: "reminder" }))).toEqual({ kind: "reminder" })
  })

  it.each([null, undefined, "x", {}, { petPush: null }, { petPush: { kind: "nap" } }])(
    "is nothing for %j",
    (metadata) => expect(readPetPush(metadata)).toBeNull()
  )
})

describe("readPetDelivery", () => {
  const source = { kind: "plugin", id: "p", name: "P" }
  it("reads a delivery, leaving out what it cannot trust", () => {
    expect(readPetDelivery({ petDelivery: { source, text: "x", link: "file:///a" } })).toEqual({
      source,
      text: "x",
    })
    const full = { source, text: "x", title: "T", link: "https://e.org", truncated: true }
    expect(readPetDelivery({ petDelivery: full })).toEqual(full)
  })

  it.each([
    null,
    {},
    { petDelivery: "x" },
    { petDelivery: { source } },
    { petDelivery: { text: "x" } },
    { petDelivery: { source: { ...source, kind: "person" }, text: "x" } },
    { petDelivery: { source: { kind: "plugin" }, text: "x" } },
  ])("is nothing for %j", (metadata) => expect(readPetDelivery(metadata)).toBeNull())
})

describe("petRowOf", () => {
  it("carries only the markers", () => {
    const metadata = { ...petPushMetadata({ kind: "reminder" }), secret: 1 }
    expect(petRowOf(metadata)).toEqual({ petPush: { kind: "reminder" } })
    expect(petRowOf({ secret: 1 })).toBeUndefined()
  })
})
