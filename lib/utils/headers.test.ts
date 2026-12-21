import { lowerHeaders } from "./headers"

describe("lowerHeaders", () => {
  it("normalizes both record and iterable headers to lowercase keys", () => {
    expect(lowerHeaders({ "Content-Type": "application/json", "X-Count": 3 })).toEqual({
      "content-type": "application/json",
      "x-count": "3",
    })
    expect(
      lowerHeaders([
        ["ETag", '"abc"'],
        ["Cache-Control", "no-store"],
      ])
    ).toEqual({
      etag: '"abc"',
      "cache-control": "no-store",
    })
  })
})
