import { IMAGE_SLICE_PART_KEY, imageSliceInfoOfPart, imageSlicesNote } from "./image-slices"

const part = (value: unknown) => ({ type: "file", [IMAGE_SLICE_PART_KEY]: value })

describe("imageSliceInfoOfPart", () => {
  it("reads a piece and the note that follows the pieces", () => {
    expect(imageSliceInfoOfPart(part({ groupId: "g", index: 0, count: 3 }))).toEqual({
      groupId: "g",
      index: 0,
      count: 3,
    })
    expect(imageSliceInfoOfPart(part({ groupId: "g", count: 3 }))).toEqual({
      groupId: "g",
      count: 3,
    })
  })

  it.each([
    ["no descriptor", { type: "file" }],
    ["no part", null],
    ["no group", part({ index: 0, count: 2 })],
    ["one piece only", part({ groupId: "g", index: 0, count: 1 })],
    ["a position past the end", part({ groupId: "g", index: 3, count: 3 })],
    ["a position that is not a number", part({ groupId: "g", index: "0", count: 3 })],
  ])("reads %s as an ordinary part", (_name, value) => {
    expect(imageSliceInfoOfPart(value)).toBeNull()
  })
})

it("tells the model the pieces are one picture", () => {
  expect(imageSlicesNote(4)).toContain("4 images just above are consecutive parts of one tall")
})
