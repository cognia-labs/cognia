import {
  httpCredentialIdsOf,
  httpCredentialProblem,
  httpOrigin,
  isHttpCredentialId,
  isHttpCredentialRef,
} from "./http-credential"

const ID = "wfcred_0123456789abcdef"

it("recognises only its own ids", () => {
  expect(isHttpCredentialId(ID)).toBe(true)
  for (const id of ["keyring:ns:key", "wfcred_", `${ID}/../x`, undefined]) {
    expect(isHttpCredentialId(id)).toBe(false)
  }
  expect(isHttpCredentialRef({ id: ID, name: "a.example" })).toBe(true)
  expect(isHttpCredentialRef({ id: "keyring:ns:key", name: "k", kind: "http" })).toBe(false)
})

it("collects the keys a workflow declares or binds, once each", () => {
  const other = "wfcred_fedcba9876543210"
  const node = (credentialRefs?: Record<string, string>) => ({ data: { credentialRefs } })
  expect(
    httpCredentialIdsOf({
      credentials: { [ID]: { id: ID, name: "a" }, k: { id: "keyring:a:b", name: "k" } },
      nodes: [node({ auth: ID }), node({ auth: other, apiKey: "keyring:a:b" }), node()],
    } as never)
  ).toEqual([ID, other])
})

it("names the site of an address", () => {
  expect(httpOrigin(" https://API.example.com:443/v1?q=1 ")).toBe("https://api.example.com")
  expect(httpOrigin("http://a.example:8080/x")).toBe("http://a.example:8080")
  for (const url of ["ftp://a.example", "{{ $vars.url }}", "https://{{host}}/v1", ""]) {
    expect(httpOrigin(url)).toBeUndefined()
  }
})

it("accepts only a key that fits a header, for one site", () => {
  const origin = "https://a.example"
  expect(httpCredentialProblem({ value: "k", origin })).toBeUndefined()
  expect(httpCredentialProblem({ value: " ", origin })).toBe("value")
  expect(httpCredentialProblem({ value: "k\r\nX-Evil: 1", origin })).toBe("value")
  expect(httpCredentialProblem({ value: "k", origin: `${origin}/path` })).toBe("origin")
})
