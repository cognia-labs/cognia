import { compileOpenApiDocument } from "./compiler"
import {
  cleanOpenApiCredentials,
  createOpenApiCredentialStore,
  isOpenApiSignedIn,
  requiredOpenApiSchemes,
  selectOpenApiSignIn,
  signOpenApiRequest,
} from "./credentials"

const provider = compileOpenApiDocument({
  openapi: "3.1.0",
  info: { title: "T", version: "1" },
  servers: [{ url: "https://api.example.test" }],
  components: {
    securitySchemes: {
      header: { type: "apiKey", in: "header", name: "X-Api-Key" },
      query: { type: "apiKey", in: "query", name: "api key" },
      cookie: { type: "apiKey", in: "cookie", name: "sid" },
      bearer: { type: "http", scheme: "Bearer" },
      basic: { type: "http", scheme: "basic" },
      oauth: { type: "oauth2" },
      unused: { type: "http", scheme: "bearer" },
    },
  },
  paths: {
    "/either": {
      get: { operationId: "either", security: [{ oauth: [] }, { bearer: [] }, {}], responses: {} },
    },
    "/both": {
      get: { operationId: "both", security: [{ header: [], query: [] }], responses: {} },
    },
    "/rest": {
      get: { operationId: "rest", security: [{ cookie: [] }, { basic: [] }], responses: {} },
    },
  },
})
const operation = (id: string) => provider.operations.find((entry) => entry.operationId === id)!
const request = {
  url: "https://api.example.test/a?x=1",
  init: { method: "GET", headers: { cookie: "theme=d" }, redirect: "manual" as const },
}

describe("OpenAPI credential store", () => {
  function keyring() {
    const values = new Map<string, string>()
    return {
      values,
      store: {
        save: jest.fn(async (key: string, value: string) => void values.set(key, value)),
        load: jest.fn(async (key: string) => values.get(key) ?? null),
        delete: jest.fn(async (key: string) => void values.delete(key)),
        isPersistent: () => true,
      },
    }
  }

  it("keeps one entry for each import, and none for an empty sign-in", async () => {
    const { store, values } = keyring()
    const credentials = createOpenApiCredentialStore(() => store)
    await credentials.save("a", { bearer: { secret: "one" } })
    await credentials.save("b", { bearer: { secret: "two" } })
    expect(await credentials.load("a")).toEqual({ bearer: { secret: "one" } })
    await credentials.save("a", {})
    expect([...values.keys()]).toEqual(["openapi/b"])
    await credentials.delete("b")
    expect(await credentials.load("b")).toEqual({})
  })

  it("fails when the store does not keep the secret", async () => {
    const { store } = keyring()
    store.save.mockResolvedValue(undefined)
    await expect(
      createOpenApiCredentialStore(() => store).save("a", { bearer: { secret: "one" } })
    ).rejects.toThrow("could not be stored")
  })
})

describe("OpenAPI sign-in selection", () => {
  it("keeps what a supported scheme was given, trimmed", () => {
    expect(
      cleanOpenApiCredentials(provider.securitySchemes, {
        bearer: { secret: " t " },
        header: { secret: "  " },
        oauth: { secret: "no" },
        basic: { username: " me ", secret: " spaces kept " },
      })
    ).toEqual({ bearer: { secret: "t" }, basic: { username: "me", secret: " spaces kept " } })
    expect(() =>
      cleanOpenApiCredentials(provider.securitySchemes, { basic: { username: "a:b", secret: "x" } })
    ).toThrow("colon")
  })

  it("prefers a sign-in over the anonymous alternative, and needs all of one", () => {
    expect(selectOpenApiSignIn(provider, operation("either"), {})).toEqual([])
    expect(selectOpenApiSignIn(provider, operation("either"), { bearer: { secret: "t" } })).toEqual(
      ["bearer"]
    )
    expect(selectOpenApiSignIn(provider, operation("both"), { header: { secret: "k" } })).toBeNull()
  })

  it("asks only for schemes an operation can use", () => {
    expect(requiredOpenApiSchemes(provider).map(({ id }) => id)).toEqual([
      "header",
      "query",
      "cookie",
      "bearer",
      "basic",
    ])
    expect(isOpenApiSignedIn({ ...provider, operations: [operation("both")] }, {})).toBe(false)
    expect(isOpenApiSignedIn(provider, {})).toBe(true)
  })
})

describe("OpenAPI request signing", () => {
  it("adds every scheme where it belongs", () => {
    const signed = signOpenApiRequest(request, provider, ["header", "query", "cookie"], {
      header: { secret: "h" },
      query: { secret: "q/1" },
      cookie: { secret: "c" },
    })
    expect(signed.request).toEqual({
      url: "https://api.example.test/a?x=1&api%20key=q%2F1",
      init: {
        method: "GET",
        headers: { "x-api-key": "h", cookie: "theme=d; sid=c" },
        redirect: "manual",
      },
    })
    expect(signed.secrets).toEqual(["h", "q/1", "c"])
    expect(request.init.headers).toEqual({ cookie: "theme=d" })
  })

  it("writes HTTP authentication, and masks the encoded form too", () => {
    const bearer = signOpenApiRequest(request, provider, ["bearer"], { bearer: { secret: "t" } })
    expect(bearer.request.init.headers.authorization).toBe("Bearer t")
    const basic = signOpenApiRequest(request, provider, ["basic"], {
      basic: { username: "me", secret: "pä" },
    })
    expect(basic.request.init.headers.authorization).toBe("Basic bWU6cMOk")
    expect(basic.secrets).toContain("bWU6cMOk")
  })
})
