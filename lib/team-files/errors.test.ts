import { TeamFilesError, isTeamFilesError, teamFilesErrorFrom } from "./errors"

function response(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const entry = {
  id: "tfe_1",
  workspaceId: "w",
  path: "a.txt",
  name: "a.txt",
  revision: 2,
  trashedAt: null,
  trashedByUserId: null,
  createdByUserId: "usr_1",
  updatedByUserId: "usr_1",
  createdAt: 1,
  updatedAt: 2,
  currentVersion: {
    id: "tfv_2",
    entryId: "tfe_1",
    entryRevision: 2,
    byteLength: 3,
    sha256: "0".repeat(64),
    mediaType: "text/plain",
    uploadedByUserId: "usr_1",
    uploadMethod: "person",
    createdAt: 2,
  },
}

describe("teamFilesErrorFrom", () => {
  it("reads a conflict with its reason and what lives at the path now", async () => {
    const error = await teamFilesErrorFrom(
      response(409, { error: "conflict", reason: "version_mismatch", current: entry })
    )
    expect(isTeamFilesError(error)).toBe(true)
    expect(error).toMatchObject({ status: 409, kind: "conflict", reason: "version_mismatch" })
    expect(error.current?.currentVersion.id).toBe("tfv_2")
    expect(error.message).toBe("conflict: version_mismatch")
  })

  it("tells quota, a disabled org, a rollout refusal and a plain refusal apart", async () => {
    expect(
      (await teamFilesErrorFrom(response(403, { error: "forbidden", reason: "quota_exceeded" })))
        .kind
    ).toBe("quota")
    expect(
      (
        await teamFilesErrorFrom(
          response(403, { error: "forbidden", reason: "team_files_disabled" })
        )
      ).kind
    ).toBe("disabled")
    const rollout = await teamFilesErrorFrom(
      response(403, {
        error: "feature_unavailable",
        feature: "team-files",
        state: "existing-only",
        reason: "feature_paused",
      })
    )
    expect(rollout).toMatchObject({
      kind: "feature_unavailable",
      feature: { state: "existing-only", reason: "feature_paused" },
    })
    expect(rollout.message).toBe("feature_unavailable")
    const scope = await teamFilesErrorFrom(
      response(403, { error: "forbidden", reason: "token_scope" })
    )
    expect(scope).toMatchObject({ kind: "forbidden", reason: "token_scope" })
  })

  it("maps every other status, keeping the size cap of a refused upload", async () => {
    expect(
      await teamFilesErrorFrom(response(413, { error: "too_large", maxBytes: 10 }))
    ).toMatchObject({ kind: "too_large", maxBytes: 10, message: "too_large" })
    expect((await teamFilesErrorFrom(response(401, { error: "unauthorized" }))).kind).toBe(
      "unauthorized"
    )
    expect((await teamFilesErrorFrom(response(404, { error: "not found" }))).kind).toBe("not_found")
    const invalid = await teamFilesErrorFrom(response(422, { error: "the path is empty" }))
    expect(invalid).toMatchObject({ kind: "invalid", message: "the path is empty" })
    expect(
      (await teamFilesErrorFrom(response(429, { error: "forbidden", reason: "too_many_uploads" })))
        .kind
    ).toBe("rate_limited")
    expect((await teamFilesErrorFrom(response(416, { error: "range not satisfiable" }))).kind).toBe(
      "range"
    )
    expect((await teamFilesErrorFrom(response(503))).kind).toBe("unavailable")
  })

  it("survives a body that is not JSON", async () => {
    const error = await teamFilesErrorFrom(
      new Response("<html>bad gateway</html>", { status: 502 })
    )
    expect(error).toBeInstanceOf(TeamFilesError)
    expect(error).toMatchObject({ kind: "unavailable", message: "team files returned 502" })
    expect(error.reason).toBeUndefined()
  })

  it("keeps no current entry on anything but a conflict", async () => {
    const error = await teamFilesErrorFrom(response(404, { error: "not found", current: entry }))
    expect(error.current).toBeUndefined()
  })

  it("reads restricted-folder metadata and access-request conflict payloads", async () => {
    const restricted = await teamFilesErrorFrom(
      response(403, {
        error: "forbidden",
        reason: "restricted_folder",
        resourceKind: "folder",
        resourceId: "tff_1",
        resourcePath: "Finance",
        canRequestAccess: true,
      })
    )
    expect(restricted).toMatchObject({
      kind: "forbidden",
      reason: "restricted_folder",
      resourceKind: "folder",
      resourceId: "tff_1",
      resourcePath: "Finance",
      canRequestAccess: true,
    })

    const dup = await teamFilesErrorFrom(
      response(409, {
        error: "conflict",
        reason: "access_request_exists",
        request: { id: "tfr_1", status: "pending" },
      })
    )
    expect(dup).toMatchObject({
      kind: "conflict",
      reason: "access_request_exists",
      request: { id: "tfr_1", status: "pending" },
    })
  })
})
