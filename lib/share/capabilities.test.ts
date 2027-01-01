import { discoverShareService, verifyShareDeployment } from "./capabilities"

const service = "https://shares.test/team"
const capabilities = {
  drafts: true,
  claims: true,
  files: false,
  organizations: true,
  maxBodyBytes: 9000,
  maxTtlSeconds: 600,
  maxBlobBytes: 20,
  maxShareBlobBytes: 60,
  maxBlobsPerShare: 3,
  blobChunkBytes: 4194304,
}

it("uses the same prefix for the anonymous reader and API without sending credentials (S10)", async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce(Response.json(capabilities))
    .mockResolvedValueOnce(
      new Response('<meta name="cognia-share-api" content="https://shares.test/team"/>', {
        headers: { "Content-Type": "text/html" },
      })
    )
  await expect(verifyShareDeployment(service, request)).resolves.toMatchObject(capabilities)
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    service + "/v1/share-capabilities",
    service + "/share/view",
  ])
  for (const [, init] of request.mock.calls) expect(init.headers).toBeUndefined()
})

it.each([
  ["no viewer", 404],
  ['<meta name="cognia-share-api" content="https://other.test"/>', 200],
  ["<html>wrong build</html>", 200],
] as const)("refuses a misconfigured deployment: %s", async (html, status) => {
  const request = jest
    .fn()
    .mockResolvedValueOnce(Response.json(capabilities))
    .mockResolvedValueOnce(new Response(html, { status, headers: { "Content-Type": "text/html" } }))
  await expect(verifyShareDeployment(service, request)).rejects.toMatchObject({ reason: "viewer" })
})

it("distinguishes old API servers from storage limits and partial capability responses (S20)", async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...capabilities, maxBodyBytes: -20 }))
    .mockResolvedValueOnce(Response.json({ ...capabilities, availableBlobBytes: 0 }))
  await expect(discoverShareService(service, request)).rejects.toMatchObject({
    reason: "unsupported",
  })
  await expect(discoverShareService(service, request)).rejects.toMatchObject({ reason: "invalid" })
  await expect(discoverShareService(service, request)).resolves.toMatchObject({
    availableBlobBytes: 0,
    files: false,
  })
})

it.each([
  "file:///tmp",
  "https://a:b@shares.test",
  "https://shares.test?a=1",
  "https://shares.test#k=test",
])("rejects ambiguous service URL %s before making a request", async (baseUrl) => {
  const request = jest.fn()
  await expect(discoverShareService(baseUrl, request)).rejects.toMatchObject({ reason: "invalid" })
  expect(request).not.toHaveBeenCalled()
})

it("records a server clock for bounded renewals without trusting the local clock", async () => {
  const request = jest
    .fn()
    .mockResolvedValue(Response.json(capabilities, { headers: { "X-Share-Time": "80000" } }))
  expect((await discoverShareService(service, request)).serverTime).toBe(80000)
})
