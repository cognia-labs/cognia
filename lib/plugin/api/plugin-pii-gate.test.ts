/**
 * Tests for the plugin-model-call PII red-line.
 */

import { preloadModulePluginApis } from "@/lib/plugin/core/module-plugin-api"
import {
  assertNoLeakingPii,
  DEFAULT_LITERAL_CREDENTIAL_POLICY,
  PluginPiiError,
  sanitizePluginNetworkEgress,
} from "./plugin-pii-gate"
import { secretRef } from "@cognia/plugin-sdk"
import { resolveNetworkCredentials } from "./network-credentials"
import { createPluginContext } from "@/lib/plugin/core/context"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import type { Plugin } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginManager } from "@/lib/plugin/core/manager"
jest.mock("@/lib/plugin/security/account-runtime-gate", () => ({
  pluginRuntimeAccountAvailable: () => true,
}))

// `ctx.a2ui` and `ctx.connectors` are built by their modules, whose plugin
// API the manager loads before it builds a context.
beforeAll(() => preloadModulePluginApis())

describe("assertNoLeakingPii", () => {
  it("passes clean text through", () => {
    expect(() => assertNoLeakingPii("p", "site", ["hello world", "no pii here"])).not.toThrow()
  })

  it("ignores empty / nullish entries", () => {
    expect(() => assertNoLeakingPii("p", "site", ["", undefined, null])).not.toThrow()
  })

  it("throws PluginPiiError for an email address", () => {
    expect(() => assertNoLeakingPii("p", "ctx.ai.chat", ["contact me at foo@bar.com"])).toThrow(
      PluginPiiError
    )
  })

  it("throws for an API-key-shaped secret", () => {
    expect(() =>
      assertNoLeakingPii("p", "ctx.ai.embed", ["sk-ant-api03-abcdefghijklmnopqrstuvwx"])
    ).toThrow(PluginPiiError)
  })

  it("carries pluginId and site on the error", () => {
    try {
      assertNoLeakingPii("my-plugin", "ctx.vector.embed", ["foo@bar.com"])
      fail("expected throw")
    } catch (error) {
      expect(error).toBeInstanceOf(PluginPiiError)
      expect((error as PluginPiiError).pluginId).toBe("my-plugin")
      expect((error as PluginPiiError).site).toBe("ctx.vector.embed")
      expect((error as PluginPiiError).message).toContain("ctx.vector.embed")
    }
  })
})

describe("sanitizePluginNetworkEgress", () => {
  it("B04: inspects the result of toJSON before allowing a structured body", () => {
    const toJSON = jest.fn(() => ({ prompt: "contact alice@example.com" }))
    expect(() =>
      sanitizePluginNetworkEgress(
        "p",
        {
          url: "https://api.example.com",
          body: { toJSON },
          piiPolicy: "block",
        },
        { literalCredentials: "inspect" }
      )
    ).toThrow(PluginPiiError)
    expect(toJSON).toHaveBeenCalledTimes(1)
  })

  it("B04: retains JSON semantics for getters, dates, omitted functions and non-finite numbers", async () => {
    const getter = jest.fn(() => "alice@example.com")
    const toJSON = jest.fn(() => ({
      get owner() {
        return getter()
      },
      when: new Date("2026-11-09T00:00:00Z"),
      omitted: () => "never sent",
      array: [undefined, () => "never sent", NaN],
      api_key: secretRef("key"),
    }))
    const egress = sanitizePluginNetworkEgress("p", {
      url: "https://api.example.com",
      body: { toJSON },
    })
    const resolved = await resolveNetworkCredentials(egress, async () => "stored-secret")
    const wire = JSON.stringify(resolved.body)
    expect(JSON.parse(wire)).toEqual({
      owner: "<EMAIL_001>",
      when: "2026-11-09T00:00:00.000Z",
      array: [null, null, null],
      api_key: "stored-secret",
    })
    expect(toJSON).toHaveBeenCalledTimes(1)
    expect(getter).toHaveBeenCalledTimes(1)
  })

  it("B04: retains JSON string encoding when toJSON returns a primitive string", () => {
    const body = sanitizePluginNetworkEgress("p", {
      url: "https://api.example.com",
      body: { toJSON: () => "alice@example.com" },
    }).body
    expect(body).toBe(JSON.stringify("<EMAIL_001>"))
  })

  it("B04: snapshots credential refs before later JSON callbacks can mutate them", async () => {
    const ref = secretRef("original-key")
    const body = {
      nested: { api_key: ref },
      later: {
        toJSON() {
          Object.assign(ref, { $secretRef: "changed-key" })
          return "safe"
        },
      },
    }
    const egress = sanitizePluginNetworkEgress("p", { url: "https://api.example.com", body })
    const readSecret = jest.fn(async () => "stored-secret")
    await resolveNetworkCredentials(egress, readSecret)
    expect(readSecret).toHaveBeenCalledWith("original-key")
  })

  it("blocks a real builtin plugin network.fetch refresh request before transport", async () => {
    const pluginId = "feishu-auth"
    const url = "https://open.feishu.cn/open-apis/authen/v2/oauth/token"
    const previousFetch = globalThis.fetch
    const fetch = jest.fn(async () => new Response("{}", { status: 200 }))
    globalThis.fetch = fetch
    const guard = getPermissionGuard()
    guard.registerPlugin(pluginId, ["network:fetch"])
    guard.setTier(pluginId, "network:fetch", "silent")
    try {
      const context = createPluginContext(
        {
          manifest: {
            id: pluginId,
            type: "frontend",
            permissions: ["network:fetch"],
            networkAccess: {
              rules: [
                {
                  domain: "open.feishu.cn",
                  methods: ["POST"],
                  paths: ["/open-apis/authen/v2/oauth/token"],
                },
              ],
            },
          },
          source: "builtin",
          config: {},
          path: "builtin://feishu-auth",
        } as Plugin,
        { createPluginServicesAPI: () => ({}) } as PluginManager
      )
      await expect(
        context.network.fetch(url, {
          method: "POST",
          body: { grant_type: "refresh_token", refresh_token: "alice@example.com" },
          piiPolicy: "block",
        })
      ).rejects.toBeInstanceOf(PluginPiiError)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      guard.unregisterPlugin(pluginId)
      globalThis.fetch = previousFetch
    }
  })

  it("pins the transitional host default to observe", () => {
    expect(DEFAULT_LITERAL_CREDENTIAL_POLICY).toBe("observe")
  })

  it("passes non-string header primitives through and refuses non-reference objects", () => {
    const egress = sanitizePluginNetworkEgress("p", {
      url: "https://api.example.com/",
      headers: { "X-Count": 3 as unknown as string, "X-Flag": true as unknown as string },
    })
    expect(egress.headers).toEqual({ "X-Count": 3, "X-Flag": true })
    expect(() =>
      sanitizePluginNetworkEgress("p", {
        url: "https://api.example.com/",
        headers: { "X-Meta": { nested: "x" } as unknown as string },
      })
    ).toThrow(/expected a string or reference/)
  })

  it("snapshots the opaque secret key and inspects the literal prefix", () => {
    const ref = secretRef("alice@example.com", { prefix: "Bearer alice@example.com " })
    const result = sanitizePluginNetworkEgress(
      "p",
      {
        url: "https://api.example.com",
        headers: { Authorization: ref },
        query: { access_token: ref },
        body: { nested: { api_key: ref } },
      },
      { literalCredentials: "inspect" }
    )
    expect(result.headers?.Authorization).not.toBe(ref)
    expect(Object.isFrozen(result.headers?.Authorization)).toBe(true)
    expect(result.headers?.Authorization).toEqual({
      $secretRef: "alice@example.com",
      prefix: "Bearer <EMAIL_001> ",
    })
    expect(result.query?.access_token).toEqual(result.headers?.Authorization)
    expect(result.body).toEqual({ nested: { api_key: result.headers?.Authorization } })
  })

  it("treats unbranded $secretRef data as ordinary JSON, including in credential fields", () => {
    const body = {
      api_key: { $secretRef: "alice@example.com", note: "bob@example.com" },
      $secretRef: "carol@example.com",
    }
    const result = sanitizePluginNetworkEgress("p", { url: "https://api.example.com", body })
    expect(result.body).toEqual({
      api_key: { $secretRef: "<EMAIL_001>", note: "<EMAIL_001>" },
      $secretRef: "<EMAIL_001>",
    })
  })

  it("blocks a PII prefix under inspect/block and preserves it under observe", () => {
    const input = {
      url: "https://api.example.com",
      headers: { Authorization: secretRef("token", { prefix: "alice@example.com " }) },
      piiPolicy: "block" as const,
    }
    expect(() =>
      sanitizePluginNetworkEgress("p", input, { literalCredentials: "inspect" })
    ).toThrow(PluginPiiError)
    expect(sanitizePluginNetworkEgress("p", input).headers?.Authorization).toEqual({
      $secretRef: "token",
      prefix: "alice@example.com ",
    })
  })

  it("inspects literal credential headers, URL query values and nested bodies", () => {
    const result = sanitizePluginNetworkEgress(
      "p",
      {
        url: "https://api.example.com?access_token=alice@example.com",
        headers: { Authorization: "Bearer alice@example.com" },
        query: { api_key: "alice@example.com" },
        body: { nested: { access_token: "alice@example.com" } },
      },
      { literalCredentials: "inspect" }
    )
    expect(result.headers?.Authorization).toBe("Bearer <EMAIL_001>")
    expect(new URL(result.url).searchParams.get("access_token")).toBe("<EMAIL_001>")
    expect(result.query?.api_key).toBe("<EMAIL_001>")
    expect(result.body).toEqual({ nested: { access_token: "<EMAIL_001>" } })
  })

  it.each([
    { headers: { note: secretRef("key") } },
    { query: { note: secretRef("key") } },
    { body: { note: secretRef("key") } },
    { body: [secretRef("key")] },
    { body: { access_token: Object.assign(secretRef("key"), { $secretRef: "" }) } },
    { body: { access_token: Object.assign(secretRef("key"), { extra: true }) } },
    { headers: { Authorization: Object.assign(secretRef("key"), { prefix: 1 }) } },
  ])("rejects misplaced or malformed references %#", (fields) => {
    expect(() =>
      sanitizePluginNetworkEgress("p", {
        url: "https://api.example.com",
        ...fields,
      } as Parameters<typeof sanitizePluginNetworkEgress>[1])
    ).toThrow(/credential reference/)
  })

  it("gates bundled Feishu network refresh credentials like any plugin request", () => {
    const result = sanitizePluginNetworkEgress(
      "feishu-auth",
      {
        url: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
        body: {
          grant_type: "refresh_token",
          client_secret: "sk-proj-abcdefghijklmnopqrstuv",
          refresh_token: "alice@example.com",
          note: "alice@example.com",
        },
      },
      { isBuiltin: true }
    )
    expect(result.body).toEqual({
      grant_type: "refresh_token",
      client_secret: expect.not.stringContaining("sk-proj-"),
      refresh_token: "<EMAIL_001>",
      note: "<EMAIL_001>",
    })
  })

  it("does not exempt OAuth-named fields in ordinary requests", () => {
    const result = sanitizePluginNetworkEgress("feishu-auth", {
      url: "https://api.example.com/messages",
      body: { grant_type: "refresh_token", refresh_token: "alice@example.com" },
    })
    expect(result.body).toEqual({ grant_type: "refresh_token", refresh_token: "<EMAIL_001>" })
  })

  const protocol = {
    grant_type: "authorization_code",
    code: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    redirect_uri: "http://localhost/callback",
    client_id: "10123456789-abc.apps.googleusercontent.com",
    code_verifier: "sk-proj-abcdefghijklmnopqrstuvwx123456789012345",
  }
  const oauthTokenKeys = new Set(Object.keys(protocol))

  it.each(["json", "form"] as const)(
    "preserves host PKCE %s protocol fields and sanitizes decoded extra values per key",
    (encoding) => {
      for (const code of [protocol.code, "1234567890", "13812345678"]) {
        for (const prefix of ["sk-", "EAA", "AIza", "ghp_"]) {
          const fields = {
            ...protocol,
            code,
            code_verifier: `${prefix}${"a".repeat(43)}`,
            token: "alice@example.com",
            secret: "bob@example.com",
            note: "carol@example.com",
            api_key: "sk-proj-abcdefghijklmnopqrstuvwx",
          }
          const result = sanitizePluginNetworkEgress(
            "provider",
            {
              url: "https://provider.example/token",
              headers: {
                "Content-Type":
                  encoding === "json"
                    ? "application/json"
                    : "application/x-www-form-urlencoded; charset=UTF-8",
              },
              body: encoding === "json" ? fields : new URLSearchParams(fields).toString(),
            },
            { oauthTokenKeys }
          )
          const body =
            encoding === "json"
              ? result.body
              : Object.fromEntries(new URLSearchParams(result.body as string))
          expect(body).toEqual({
            ...fields,
            token: "<EMAIL_001>",
            secret: "<EMAIL_001>",
            note: "<EMAIL_001>",
          })
        }
      }
    }
  )

  it.each(["object", "json", "form"])("sanitizes a non-exempt code override in %s", (encoding) => {
    const fields = { ...protocol, code: "alice@example.com" }
    const result = sanitizePluginNetworkEgress(
      "provider",
      {
        url: "https://provider.example/token",
        headers: {
          "content-type":
            encoding === "form" ? "application/x-www-form-urlencoded" : "application/json",
        },
        body:
          encoding === "object"
            ? fields
            : encoding === "json"
              ? JSON.stringify(fields)
              : new URLSearchParams(fields).toString(),
      },
      { oauthTokenKeys: new Set([...oauthTokenKeys].filter((key) => key !== "code")) }
    )
    const body =
      encoding === "object"
        ? result.body
        : encoding === "json"
          ? JSON.parse(result.body as string)
          : Object.fromEntries(new URLSearchParams(result.body as string))
    expect(body).toEqual({ ...fields, code: "<EMAIL_001>" })
  })

  it("does not treat nested or non-string protocol values as host credentials", () => {
    const result = sanitizePluginNetworkEgress(
      "provider",
      {
        url: "https://provider.example/token",
        body: { code: { code: "alice@example.com" }, extra: { code: "bob@example.com" } },
      },
      { oauthTokenKeys }
    )
    expect(result.body).toEqual({ code: { code: "<EMAIL_001>" }, extra: { code: "<EMAIL_001>" } })
  })

  it("still blocks PII in marked extra values under the strict policy", () => {
    expect(() =>
      sanitizePluginNetworkEgress(
        "provider",
        {
          url: "https://provider.example/token",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...protocol, note: "alice@example.com" }).toString(),
          piiPolicy: "block",
        },
        { oauthTokenKeys }
      )
    ).toThrow(PluginPiiError)
  })

  it("keeps unmarked form inspection unchanged", () => {
    const body = new URLSearchParams({ note: "alice@example.com" }).toString()
    expect(
      sanitizePluginNetworkEgress("provider", {
        url: "https://provider.example/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }).body
    ).toBe(body)
  })

  it.each(["authorization_code", "client_credentials"])(
    "does not exempt the bundled Feishu %s grant",
    (grant_type) => {
      const result = sanitizePluginNetworkEgress(
        "feishu-auth",
        {
          url: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
          body: { grant_type, code: "alice@example.com", client_secret: "bob@example.com" },
        },
        { isBuiltin: true }
      )
      expect(result.body).toEqual({ grant_type, code: "<EMAIL_001>", client_secret: "<EMAIL_001>" })
    }
  )

  it("does not exempt an externally installed Feishu namesake", () => {
    const result = sanitizePluginNetworkEgress("feishu-auth", {
      url: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
      body: { grant_type: "refresh_token", refresh_token: "alice@example.com" },
    })
    expect(result.body).toEqual({ grant_type: "refresh_token", refresh_token: "<EMAIL_001>" })
  })

  it("gates Feishu refresh credentials in both JSON and form bodies", () => {
    const fields = {
      grant_type: "refresh_token",
      refresh_token: "alice@example.com",
      code: "bob@example.com",
      code_verifier: "carol@example.com",
    }
    const result = sanitizePluginNetworkEgress(
      "feishu-auth",
      {
        url: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
        body: JSON.stringify(fields),
      },
      { isBuiltin: true }
    )
    expect(JSON.parse(result.body as string)).toEqual({
      ...fields,
      refresh_token: "<EMAIL_001>",
      code: "<EMAIL_001>",
      code_verifier: "<EMAIL_001>",
    })
    expect(
      sanitizePluginNetworkEgress(
        "feishu-auth",
        {
          url: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "refresh_token=1234567890",
        },
        { isBuiltin: true }
      ).body
    ).not.toBe("refresh_token=1234567890")
  })

  it.each([
    ["ordinary-plugin", "https://open.feishu.cn/open-apis/authen/v2/oauth/token"],
    ["ordinary-plugin", "https://example.com/token"],
    ["feishu-auth", "https://example.com/token"],
    ["feishu-auth", "https://open.feishu.cn/open-apis/authen/v2/oauth/token?other=1"],
    ["feishu-auth", "https://open.feishu.cn/open-apis/authen/v2/oauth/token#other"],
    ["feishu-auth", "https://person@open.feishu.cn/open-apis/authen/v2/oauth/token"],
  ])("does not classify credentials outside Feishu transport ownership: %s %s", (pluginId, url) => {
    const result = sanitizePluginNetworkEgress(
      pluginId,
      {
        url,
        body: { grant_type: "refresh_token", refresh_token: "alice@example.com" },
      },
      { isBuiltin: true }
    )
    expect(result.body).toEqual({ grant_type: "refresh_token", refresh_token: "<EMAIL_001>" })
  })
  it("redacts PII deeply while preserving explicit credential fields", () => {
    const result = sanitizePluginNetworkEgress("sre", {
      url: "https://api.example.com/logs?owner=alice@example.com",
      headers: {
        "x-api-key": "sk-proj-abcdefghijklmnopqrstuv",
        "x-customer-email": "alice@example.com",
      },
      body: {
        api_key: "sk-proj-abcdefghijklmnopqrstuv",
        query: { owner: "alice@example.com" },
      },
    })

    expect(decodeURIComponent(result.url)).toContain("owner=<EMAIL_001>")
    expect(result.headers?.["x-api-key"]).toBe("sk-proj-abcdefghijklmnopqrstuv")
    expect(result.headers?.["x-customer-email"]).toBe("<EMAIL_001>")
    expect(result.body).toEqual({
      api_key: "sk-proj-abcdefghijklmnopqrstuv",
      query: { owner: "<EMAIL_001>" },
    })
  })

  it("blocks instead of rewriting when the strict policy is requested", () => {
    expect(() =>
      sanitizePluginNetworkEgress("sre", {
        url: "https://api.example.com/logs",
        body: { query: "owner alice@example.com" },
        piiPolicy: "block",
      })
    ).toThrow(PluginPiiError)
  })

  it("sanitizes JSON string bodies without changing their transport shape", () => {
    const result = sanitizePluginNetworkEgress("sre", {
      url: "https://api.example.com/logs",
      body: JSON.stringify({ owner: "alice@example.com" }),
    })

    expect(typeof result.body).toBe("string")
    expect(JSON.parse(result.body as string)).toEqual({ owner: "<EMAIL_001>" })
  })
})
