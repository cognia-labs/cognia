import { petPushMetadata, readPetPush } from "./pet-turns"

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
