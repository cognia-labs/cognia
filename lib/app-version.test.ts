/** @jest-environment node */

import { APP_VERSION, BUILD_IDENTITY, BUILD_IDENTITY_META } from "./app-version"
import pkg from "../package.json"

describe("APP_VERSION", () => {
  it("is a non-empty string", () => {
    expect(typeof APP_VERSION).toBe("string")
    expect(APP_VERSION.length).toBeGreaterThan(0)
  })

  it("matches the version field in package.json", () => {
    expect(APP_VERSION).toBe(pkg.version)
  })

  it("conforms to semver shape (MAJOR.MINOR.PATCH)", () => {
    // Accept optional pre-release / build-metadata suffixes per semver spec.
    const semverRe = /^\d+\.\d+\.\d+/
    expect(APP_VERSION).toMatch(semverRe)
  })

  it("does not contain undefined or null placeholders", () => {
    expect(APP_VERSION).not.toContain("undefined")
    expect(APP_VERSION).not.toContain("null")
  })
})

describe("BUILD_IDENTITY", () => {
  const ENV_KEYS = [
    "NEXT_PUBLIC_GIT_COMMIT",
    "NEXT_PUBLIC_BUILD_TIME",
    "NEXT_PUBLIC_PLATFORM",
    "NEXT_PUBLIC_E2E",
    "NEXT_PUBLIC_COGNIA_SAME_ORIGIN_HOST",
  ] as const

  function identityWith(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
    const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
    for (const key of ENV_KEYS) delete process.env[key]
    Object.assign(process.env, env)
    try {
      let identity: typeof BUILD_IDENTITY | undefined
      jest.isolateModules(() => {
        identity =
          jest.requireActual<typeof import("./app-version")>("./app-version").BUILD_IDENTITY
      })
      return identity!
    } finally {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }

  it("is a shared web export with no commit when the build names nothing", () => {
    expect(identityWith({})).toEqual({
      version: pkg.version,
      commit: null,
      builtAt: null,
      variant: "web",
      e2e: false,
      sameOriginHost: false,
    })
  })

  it("names the Capacitor variant, an E2E export, same-origin host and commit", () => {
    expect(
      identityWith({
        NEXT_PUBLIC_GIT_COMMIT: "a2ee28e43d",
        NEXT_PUBLIC_BUILD_TIME: "2026-12-03T00:00:00.000Z",
        NEXT_PUBLIC_PLATFORM: "mobile",
        NEXT_PUBLIC_E2E: "1",
        NEXT_PUBLIC_COGNIA_SAME_ORIGIN_HOST: "1",
      })
    ).toEqual({
      version: pkg.version,
      commit: "a2ee28e43d",
      builtAt: "2026-12-03T00:00:00.000Z",
      variant: "mobile",
      e2e: true,
      sameOriginHost: true,
    })
  })

  it("writes under one meta name the export tools read back", () => {
    expect(BUILD_IDENTITY_META).toBe("cognia-build")
  })
})
