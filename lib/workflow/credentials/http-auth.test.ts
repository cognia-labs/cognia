import {
  httpAuthHeader,
  httpCredentialKind,
  httpSecretForms,
  isAuthHeaderName,
  maskSecrets,
} from "./http-auth"

it("rejects header names that the client owns or that are not names", () => {
  expect(isAuthHeaderName("X-API-Key")).toBe(true)
  for (const name of ["", "X Key", "{{ name }}", "Host", "content-length"]) {
    expect(isAuthHeaderName(name)).toBe(false)
  }
})

it.each([
  [{ type: "bearer" }, "k1", { name: "Authorization", value: "Bearer k1" }],
  [{ type: "bearer", header: "X-Auth" }, "k1", { name: "X-Auth", value: "Bearer k1" }],
  [{ type: "basic" }, "ü:p", { name: "Authorization", value: "Basic w7w6cA==" }],
  [{ type: "header", header: "X-API-Key" }, "k1", { name: "X-API-Key", value: "k1" }],
] as const)("builds the header of %j", (auth, key, expected) => {
  expect(httpAuthHeader(auth, key)).toEqual(expected)
})

it("masks every form of a key a server echoes", () => {
  const forms = httpSecretForms({ type: "basic" }, "ann:s3cret")
  const echoed = {
    headers: { authorization: "Basic YW5uOnMzY3JldA==" },
    list: ["token YW5uOnMzY3JldA==", "password s3cret", 1, null],
    s3cret: true,
  }
  expect(maskSecrets(echoed, forms)).toEqual({
    headers: { authorization: "***" },
    list: ["token ***", "password ***", 1, null],
    "***": true,
  })
})

it("keeps a username with its password apart from a plain key", () => {
  expect(httpCredentialKind("bearer")).toBe(httpCredentialKind("header"))
  expect(httpCredentialKind("basic")).not.toBe(httpCredentialKind("bearer"))
})
