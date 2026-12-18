import { ACCOUNT_BIND_PERSON_COMMAND, ACCOUNT_PERSON_COMMAND } from "./host-person"
import { HostLinkRetryRefused, readHostLink, retryHostLink } from "./host-link"
import type { CloudSessionState } from "./cloud-session"

const USER = `usr_${"a".repeat(32)}`

function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
}

function hostWith(person: unknown) {
  const invokeFn = jest.fn(async (command: string) => {
    if (command === ACCOUNT_PERSON_COMMAND) {
      if (person instanceof Error) throw person
      return person
    }
    return undefined
  })
  return { invokeFn: invokeFn as never, isDesktop: () => true, calls: invokeFn }
}

const active = (userId = USER): CloudSessionState => ({
  status: "active",
  session: {
    issuer: "https://id.example.test/api/auth",
    clientId: "app",
    resource: "https://api.example.test",
    accessToken: token({ iss: "https://id.example.test/api/auth", sub: userId }),
    scopes: [],
  },
  identity: { userId, logtoSubject: userId },
})

describe("readHostLink", () => {
  it("is not applicable off the desktop", async () => {
    expect(await readHostLink("acct_a", USER, { host: { isDesktop: () => false } })).toBe(
      "not-applicable"
    )
  })

  it("tells connected, not linked, another person and unavailable apart", async () => {
    expect(
      await readHostLink("acct_a", USER, {
        host: hostWith({ localAccountNamespace: "acct_a", userId: USER, orgId: null }),
      })
    ).toBe("connected")
    expect(
      await readHostLink("acct_a", USER, {
        host: hostWith({
          localAccountNamespace: "acct_a",
          userId: "usr_derived",
          orgId: null,
          canonicalUserId: USER,
        }),
      })
    ).toBe("connected")
    expect(await readHostLink("acct_a", USER, { host: hostWith(null) })).toBe("not-linked")
    expect(
      await readHostLink("acct_a", USER, {
        host: hostWith({ localAccountNamespace: "acct_a", userId: "usr_other", orgId: null }),
      })
    ).toBe("another-person")
    expect(await readHostLink("acct_a", USER, { host: hostWith(new Error("no store")) })).toBe(
      "unavailable"
    )
  })
})

describe("retryHostLink", () => {
  it("binds the person the profile is still signed in as", async () => {
    const host = hostWith({ localAccountNamespace: "acct_a", userId: USER, orgId: null })
    expect(await retryHostLink("acct_a", USER, { host, readState: async () => active() })).toBe(
      "connected"
    )
    expect(host.calls).toHaveBeenCalledWith(
      ACCOUNT_BIND_PERSON_COMMAND,
      // A non-official issuer derives the host's id; the binding's id rides along.
      expect.objectContaining({ localAccountId: "acct_a", canonicalUserId: USER })
    )
  })

  it("refuses when the profile signed out or another person signed in meanwhile", async () => {
    const host = hostWith(null)
    await expect(
      retryHostLink("acct_a", USER, {
        host,
        readState: async () => ({ status: "signed-out" }),
      })
    ).rejects.toBeInstanceOf(HostLinkRetryRefused)
    await expect(
      retryHostLink("acct_a", USER, { host, readState: async () => active("usr_other") })
    ).rejects.toBeInstanceOf(HostLinkRetryRefused)
    expect(host.calls).not.toHaveBeenCalledWith(ACCOUNT_BIND_PERSON_COMMAND, expect.anything())
  })
})
