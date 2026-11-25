import { RetrievalDomainUnavailableError, domainFailureReason } from "./domain-errors"

describe("domainFailureReason", () => {
  it("reports the reason a member gave", () => {
    const error = new RetrievalDomainUnavailableError("no SQLite binding")
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("RetrievalDomainUnavailableError")
    expect(domainFailureReason(error)).toBe("no SQLite binding")
  })

  it("keeps any other error's message to itself", () => {
    expect(domainFailureReason(new Error("/Users/me/secret path"))).toBe("unreadable")
    expect(domainFailureReason("boom")).toBe("unreadable")
  })
})
