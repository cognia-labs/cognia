import { SqliteIDBOpenDBRequest, SqliteIDBRequest } from "./idb-request"

describe("sqlite-indexeddb idb-request", () => {
  it("throws InvalidStateError when reading result or error while pending", () => {
    const req = new SqliteIDBRequest<string>()
    expect(req.readyState).toBe("pending")
    expect(() => req.result).toThrow(/not finished/)
    expect(() => req.error).toThrow(/not finished/)

    req._readyState = "done"
    req._result = "ok"
    req._error = null
    expect(req.result).toBe("ok")
    expect(req.error).toBeNull()
    expect(Object.prototype.toString.call(req)).toBe("[object IDBRequest]")

    const openReq = new SqliteIDBOpenDBRequest()
    expect(Object.prototype.toString.call(openReq)).toBe("[object IDBOpenDBRequest]")
  })
})
