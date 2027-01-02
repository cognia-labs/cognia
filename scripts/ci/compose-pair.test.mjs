import assert from "node:assert/strict"
import { test } from "node:test"
import { invitationFromPairJson, pairArguments } from "./compose-pair.mjs"

test("an issued relay or direct invitation is returned as is", () => {
  for (const invitation of ["cgnp4|eyJiYXNlIjoiaHR0cHMifQ", "cgnp3|eyJiYXNlIjoiaHR0cHMifQ"]) {
    const stdout = `\n${JSON.stringify({ status: "issued", invitation, hasRelay: true, expiresAtMs: 1 })}\n`
    assert.equal(invitationFromPairJson(stdout), invitation)
  }
})

test("a refusal fails with the Host's reason, never an empty payload", () => {
  const stdout = JSON.stringify({
    status: "refused",
    cause: "not_running",
    message: "no relay invitation: connection refused",
  })
  assert.throws(
    () => invitationFromPairJson(stdout),
    /refused \(not_running\): no relay invitation/
  )
  assert.throws(() => invitationFromPairJson(""), /no JSON answer/)
  assert.throws(
    () => invitationFromPairJson(JSON.stringify({ status: "issued", invitation: "cgnp9|x" })),
    /without a usable invitation/
  )
})

test("pair always runs as JSON and direct, with caller flags last", () => {
  assert.deepEqual(pairArguments("cognia-server", "e2e", ["--tenant-id", "t"]), [
    "compose",
    "exec",
    "-T",
    "cognia-server",
    "cognia-server",
    "pair",
    "--json",
    "--direct",
    "--device-name",
    "e2e",
    "--tenant-id",
    "t",
  ])
  assert.throws(() => pairArguments("", "e2e"), /usage/)
})

test("each compose scenario mints only its own invitation, on demand, with bounded execution", async () => {
  const { webHeadlessInvitation } = await import("./compose-pair.mjs")
  const env = { COGNIA_REAL_PAIR_MODE: "compose", COGNIA_REAL_COMPOSE_DIR: "deploy/compose" }
  const calls = []
  const execute = async (file, args, options) => {
    calls.push({ file, args, options })
    const invitation = "cgnp3|test_" + calls.length
    return {
      stdout:
        file === "docker" ? JSON.stringify({ status: "issued", invitation }) : invitation + "\n",
    }
  }
  for (const [key, device] of [
    ["COGNIA_REAL_PAIR_PAYLOAD", "web-e2e"],
    ["COGNIA_REAL_LIFECYCLE_PAIR_PAYLOAD", "web-e2e-lifecycle"],
    ["COGNIA_REAL_ADMIN_PAIR_PAYLOAD", "web-e2e-admin"],
    ["COGNIA_REAL_REVOKEE_PAIR_PAYLOAD", "web-e2e-revokee"],
    ["COGNIA_REAL_SECOND_PAIR_PAYLOAD", "web-e2e-secondary"],
    ["COGNIA_REAL_OIDC_MEMBER_PAIR_PAYLOAD", "member"],
    ["COGNIA_REAL_OIDC_OWNER_PAIR_PAYLOAD", "owner"],
  ]) {
    const count = calls.length
    const payload = await webHeadlessInvitation(key, env, execute)
    assert.equal(calls.length, count + 1)
    assert.equal(payload, "cgnp3|test_" + (count + 1))
    const { file, args, options } = calls.at(-1)
    assert.equal(options.killSignal, "SIGKILL")
    assert.ok(options.timeout > 0 && options.timeout <= 60_000)
    if (key.includes("_OIDC_")) {
      assert.equal(file, process.execPath)
      assert.match(args[0], /compose-person-hosts\.mjs$/)
      assert.deepEqual(args.slice(1), ["pair", device])
    } else {
      const second = key.includes("_SECOND_")
      assert.equal(file, "docker")
      assert.equal(options.cwd, env.COGNIA_REAL_COMPOSE_DIR)
      assert.deepEqual(
        args,
        pairArguments(second ? "cognia-server-secondary" : "cognia-server", device, [
          "--advertise-url",
          second ? "https://127.0.0.1:27891" : "https://cognia.localhost",
        ])
      )
    }
  }
  assert.equal(
    await webHeadlessInvitation("COGNIA_REAL_PAIR_PAYLOAD", env, execute),
    "cgnp3|test_8"
  )
})

test("an externally supplied invitation never launches Compose and command failures omit payloads", async () => {
  const { webHeadlessInvitation } = await import("./compose-pair.mjs")
  const key = "COGNIA_REAL_PAIR_PAYLOAD"
  const env = { COGNIA_REAL_COMPOSE_DIR: "deploy/compose" }
  const invitation = "cgnp4|test_owner"
  let attempts = 0
  const failed = async () => {
    attempts++
    throw Object.assign(new Error(invitation), { code: "ETIMEDOUT", stderr: invitation })
  }
  assert.equal(await webHeadlessInvitation(key, { ...env, [key]: invitation }, failed), invitation)
  await assert.rejects(webHeadlessInvitation(key, env, failed), /COGNIA_REAL_PAIR_PAYLOAD/)
  assert.equal(attempts, 0)
  await assert.rejects(
    webHeadlessInvitation(key, { ...env, COGNIA_REAL_PAIR_MODE: "compose" }, failed),
    (error) => {
      assert.match(error.message, /ETIMEDOUT/)
      assert.doesNotMatch(String(error), /cgnp|test_owner/)
      return true
    }
  )
  assert.equal(attempts, 1)
})
