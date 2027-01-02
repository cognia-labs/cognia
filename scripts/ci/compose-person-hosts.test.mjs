import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import {
  credentialsFor,
  partitionsFor,
  serviceConfig,
  assertStopped,
  assertUnmounted,
  seedPlan,
} from "./compose-person-hosts.mjs"

const project = "cognia-e2e-237-3"
const directory = "/var/tmp/cognia-headless-t2L1nO"

test("each organization Host has one expiring authority, including generation checks", () => {
  const env = credentialsFor(project, 10_000)
  const grants = JSON.parse(env.COLLAB_MULTI_TENANT_HOST_CREDENTIALS)
  assert.equal(grants.length, 3)
  assert.equal(new Set(grants.map((g) => g.credentialSha256)).size, 3)
  for (const [role, org] of [
    ["owner", "org_e2e-owner"],
    ["member", "org_e2e-member"],
    ["cloud", "org_smoke-persons"],
  ]) {
    const key = role === "cloud" ? "CLOUD" : "OIDC_" + role.toUpperCase()
    const value = env[`COGNIA_${key}_COLLAB_SERVICE_CREDENTIAL`]
    const hash = createHash("sha256").update(value).digest("hex")
    const grant = grants.find((g) => g.credentialSha256 === hash)
    assert.equal(grant.hostId, project + "-" + role)
    assert.equal(grant.orgId, org)
    assert.equal(grant.revoked, false)
    assert.deepEqual(grant.allowedVerbs.toSorted(), [
      "device_person.bind",
      "org_people.read",
      "partition.bind",
      ...(role === "cloud" ? ["partition.purge"] : []),
      "standing.read",
      "standing.stream",
      "workspace_access.read",
    ])
    assert.ok(grant.expiresAtMs > 10_000 && grant.expiresAtMs <= 10_000 + 3 * 60 * 60_000)
  }
})

test("disk identities cover the two roles and both generations of the purged person", () => {
  const base = directory + "/cloud"
  const members = partitionsFor(directory, "member")
  const owners = partitionsFor(directory, "owner")
  const cloud = partitionsFor(directory, "cloud")
  assert.deepEqual(members, [
    directory + "/member/data/persons/pb_cbac9146625aec521ea2d40c/ep1_gen1",
  ])
  assert.deepEqual(owners, [directory + "/owner/data/persons/pb_55e660dc99e18ef51e79fe03/ep1_gen1"])
  const bob = "pb_a1b76806e57a034df77d3bf0"
  assert.deepEqual(cloud.toSorted(), [
    base + "/data/persons/pb_74e00397f259557641a2a79b/ep1_gen1",
    base + "/data/persons/" + bob + "/ep1_gen1",
    base + "/data/persons/" + bob + "/ep2_gen2",
    base +
      "/private/f181930833c0d8115311df5fe53cd3004b48746c8297e811c2fde44801083b7f/" +
      bob +
      "_ep1_gen1",
  ])
  assert.throws(() => partitionsFor(directory, "../"), /role/)
  assert.throws(() => partitionsFor("/tmp/foreign", "owner"), /directory/)
})

test("refuse mismatched deployments and unsafe fixture config before launching the Host", () => {
  const env = credentialsFor(project)
  const service = {
    environment: {
      COGNIA_DEPLOYMENT_ID: project + "-member",
      COGNIA_DEPLOYMENT_MODE: "multi-tenant",
      COGNIA_EXECUTION: "disabled",
      COGNIA_COLLAB_ORG_ID: "org_e2e-member",
      COGNIA_COLLAB_SERVICE_CREDENTIAL: env.COGNIA_OIDC_MEMBER_COLLAB_SERVICE_CREDENTIAL,
      COGNIA_PUBLIC_URL: "https://member.cognia.localhost:27892",
    },
  }
  const config = serviceConfig(directory, "member", service, env)
  assert.equal(config.COGNIA_DATA_DIR, directory + "/member/data")
  assert.equal(config.COGNIA_PORT, "27892")
  assert.equal(config.HOME, directory + "/member/home")
  assert.equal(config.COGNIA_SIDECAR_SCRIPT, "/app/brain/sidecar/claude-host.mjs")
  assert.equal(config.COGNIA_DEPLOYMENT_ID, project + "-member")
  for (const change of [
    { COGNIA_DEPLOYMENT_ID: "other" },
    { COGNIA_EXECUTION: "enabled" },
    { COGNIA_COLLAB_SERVICE_CREDENTIAL: env.COGNIA_OIDC_OWNER_COLLAB_SERVICE_CREDENTIAL },
    { COGNIA_COLLAB_ORG_ID: "org_e2e-owner" },
    { COGNIA_PUBLIC_URL: "https://example.com:27892" },
    { COGNIA_MASTER_KEY: "a\nB=c" },
  ])
    assert.throws(() =>
      serviceConfig(
        directory,
        "member",
        { environment: { ...service.environment, ...change } },
        env
      )
    )
})

test("cleanup refuses active services and any remaining mount below its own root", () => {
  for (const state of ["active", "activating", "deactivating", "reloading", "", "unknown"]) {
    assert.throws(() => assertStopped("member", state), /Host/)
  }
  assertStopped("owner", "inactive")
  assertStopped("owner", "failed")
  assertUnmounted(directory, "/\n/var/tmp/foreign\n" + directory + "-sibling\n")
  for (const point of [directory, directory + "/cloud/data", directory + "/other/mount"]) {
    assert.throws(() => assertUnmounted(directory, "/\n" + point + "\n"), /mount/)
  }
})

test("role sessions use the matching OIDC subjects and independently scoped memberships", () => {
  const plan = seedPlan()
  assert.deepEqual(
    plan.map(({ variables, member }) => [
      variables.USER_ID,
      variables.IDENTITY_SUBJECT,
      variables.LOGTO_ORG_ID,
      variables.ORG_ID,
      variables.WORKSPACE_ID,
      member,
    ]),
    [
      [
        "usr_e2e-member",
        "user:web-headless-member",
        "tenant-e2e-member",
        "org_e2e-member",
        "workspace-e2e-member",
        true,
      ],
      [
        "usr_e2e-owner",
        "user:web-headless-owner",
        "tenant-e2e-owner",
        "org_e2e-owner",
        "workspace-e2e-owner",
        false,
      ],
      [
        "usr_smoke-ada",
        "smoke-ada",
        "logto-smoke-persons",
        "org_smoke-persons",
        "workspace-smoke-persons",
        false,
      ],
      [
        "usr_smoke-bob",
        "smoke-bob",
        "logto-smoke-persons",
        "org_smoke-persons",
        "workspace-smoke-persons",
        true,
      ],
      [
        "usr_smoke-idle",
        "smoke-idle",
        "logto-smoke-persons",
        "org_smoke-persons",
        "workspace-smoke-persons",
        true,
      ],
    ]
  )
  assert.equal(new Set(plan.map(({ variables }) => variables.IDENTITY_ID)).size, 5)
})
