/** @jest-environment node */
import { createPublicKey, verify } from "node:crypto"

import { createGithubAppJwt, GithubAppKeyMalformed, normalizeGithubAppKey } from "./github-app-key"
import { appKey } from "./github-test-support"

const NOW = Date.parse("2026-12-30T12:00:00Z")

const decoded = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as unknown

it.each(["pkcs1", "pkcs8"] as const)("signs for the App with a %s key", async (form) => {
  const pem = appKey("app", form)
  expect(pem).toContain(form === "pkcs1" ? "BEGIN RSA PRIVATE KEY" : "BEGIN PRIVATE KEY")
  const [header, claims, signature] = (await createGithubAppJwt(7, pem, NOW)).split(".")
  expect(decoded(header)).toEqual({ alg: "RS256", typ: "JWT" })
  // Allows for a clock that is a little ahead, and ends within GitHub's ten minutes.
  expect(decoded(claims)).toEqual({ iss: 7, iat: NOW / 1000 - 60, exp: NOW / 1000 + 540 })
  expect(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      createPublicKey(pem),
      Buffer.from(signature, "base64url")
    )
  ).toBe(true)
})

it("keeps one form, however the key was given", async () => {
  const stored = await normalizeGithubAppKey(appKey("app", "pkcs8"))
  await expect(normalizeGithubAppKey(appKey("app", "pkcs1"))).resolves.toBe(stored)
  const pasted = `  ${appKey("app", "pkcs1").trim().replaceAll("\n", "\\n")}  `
  await expect(normalizeGithubAppKey(pasted)).resolves.toBe(stored)
  await expect(normalizeGithubAppKey(stored)).resolves.toBe(stored)
  const bare = stored.replaceAll(/-----[A-Z ]+-----/g, "")
  await expect(normalizeGithubAppKey(bare)).resolves.toBe(stored)
  expect(stored).toMatch(/^-----BEGIN PRIVATE KEY-----\n/)
})

it.each([
  ["nothing", ""],
  ["a token", "ghp_000000000000000000000000"],
  ["half a key", appKey().slice(0, 200)],
  ["other bytes", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"],
  ["another kind of key", appKey().replaceAll("PRIVATE KEY", "EC PRIVATE KEY")],
])("turns down %s without quoting it", async (_name, pem) => {
  const failure = await normalizeGithubAppKey(pem).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(GithubAppKeyMalformed)
  if (pem) expect(String(failure)).not.toContain(pem.slice(0, 40))
})
