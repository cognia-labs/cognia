import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { buildJob, prefetch } from "./prefetch-sandbox-images.mjs"

const image = "127.0.0.1:5000/tenant/project@sha256:" + "a".repeat(64)
const bundle = "ghcr.io/cognia-labs/bundle@sha256:" + "b".repeat(64)
const helper = "docker.io/library/busybox@sha256:" + "c".repeat(64)
const input = { image, bundle, helper, namespace: "tenant", node: "worker-1.example.com" }

test("one bounded prefetch is scheduled through the provider's placement constraints", () => {
  const job = buildJob({
    ...input,
    "runtime-class": "kata",
    "service-account": "provider",
    "pull-secret": ["pull-one", "pull-two"],
    selector: ["kubernetes.io/arch=arm64", "worker_pool=default"],
    deadline: "90",
  })
  assert.equal(job.kind, "Job")
  assert.equal(job.metadata.namespace, "tenant")
  assert.equal(job.spec.activeDeadlineSeconds, 90)
  assert.equal(job.spec.backoffLimit, 0)
  assert.equal(job.spec.ttlSecondsAfterFinished, 60)
  const pod = job.spec.template.spec
  assert.equal(pod.nodeName, undefined)
  assert.equal(pod.runtimeClassName, "kata")
  assert.equal(pod.serviceAccountName, "provider")
  assert.deepEqual(pod.imagePullSecrets, [{ name: "pull-one" }, { name: "pull-two" }])
  assert.deepEqual(pod.nodeSelector, { "kubernetes.io/arch": "arm64", worker_pool: "default" })
  assert.deepEqual(
    pod.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms,
    [{ matchFields: [{ key: "metadata.name", operator: "In", values: [input.node] }] }]
  )
  assert.equal(pod.restartPolicy, "Never")
  assert.equal(pod.automountServiceAccountToken, false)
  assert.equal(pod.enableServiceLinks, false)
  assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault")
  assert.equal(pod.securityContext.runAsNonRoot, true)
  assert.equal(pod.containers.length, 1)
  assert.equal(pod.initContainers, undefined)
  const c = pod.containers[0]
  assert.equal(c.image, helper)
  assert.deepEqual(c.command, ["/bin/busybox", "true"])
  assert.equal(c.env, undefined)
  assert.deepEqual(c.securityContext.capabilities.drop, ["ALL"])
  assert.equal(c.securityContext.readOnlyRootFilesystem, true)
  assert.equal(c.securityContext.allowPrivilegeEscalation, false)
  assert.ok(
    c.resources.limits.memory && c.resources.limits.cpu && c.resources.limits["ephemeral-storage"]
  )
  assert.equal(c.volumeMounts.length, 2)
  assert.ok(c.volumeMounts.every((v) => v.readOnly === true))
  assert.deepEqual(
    pod.volumes.map((v) => v.image),
    [image, bundle].map((reference) => ({ reference, pullPolicy: "IfNotPresent" }))
  )
})

test("rejects mutable images, inline credentials, selector ambiguity and invalid node or deadline", () => {
  for (const invalid of [
    { image: "repo/image:latest" },
    { image: image.replace("5000", "99999") },
    { bundle: bundle.replace("ghcr.io", "secrets:token@ghcr.io") },
    { bundle: bundle.replace("/bundle@", "/bundle:v2@") },
    { helper: helper.slice(1, -1) },
    { namespace: "tenant/other" },
    { node: "../worker" },
    { node: "" },
    { "runtime-class": "invalid/cls" },
    { "service-account": "foo/bar" },
    { "pull-secret": ["unsafe/name"] },
    { selector: ["node=1", "node=2"] },
    { selector: ["node=1=2"] },
    { selector: ["no-value"] },
    { deadline: "0" },
    { deadline: "3601" },
    { deadline: "NaN" },
  ])
    assert.throws(() => buildJob({ ...input, ...invalid }))
})

const created = { ...buildJob(input), metadata: { name: "cognia-prefetch-abcde", uid: "job-uid" } }
function fake(results) {
  const calls = []
  const send = (verb, path, data) => {
    calls.push({ verb, path, data })
    const next = results.shift()
    if (next instanceof Error) throw next
    return next
  }
  return { send, calls }
}

test("successful readback deletes exactly the created Job using a UID precondition", async () => {
  const { send, calls } = fake([
    created,
    { ...created, status: { conditions: [{ type: "Complete", status: "True" }] } },
    {},
  ])
  const result = await prefetch(buildJob(input), send)
  assert.equal(result.node, input.node)
  assert.equal(result.job, created.metadata.name)
  assert.deepEqual(
    calls.map((c) => c.verb),
    ["create", "get", "delete"]
  )
  assert.equal(calls[2].path, "/apis/batch/v1/namespaces/tenant/jobs/cognia-prefetch-abcde")
  assert.equal(calls[2].data.preconditions.uid, "job-uid")
  assert.equal(calls[2].data.propagationPolicy, "Foreground")
})

test("failed, replaced and cancelled Jobs clean up by the original UID without relaunching", async () => {
  for (const failure of [
    {
      ...created,
      status: { conditions: [{ type: "Failed", status: "True", reason: "DeadlineExceeded" }] },
    },
    { metadata: { ...created.metadata, uid: "different" } },
    new Error("read failed"),
  ]) {
    const { send, calls } = fake([created, failure, {}])
    await assert.rejects(prefetch(buildJob(input), send))
    assert.deepEqual(
      calls.map((c) => c.verb),
      ["create", "get", "delete"]
    )
    assert.equal(calls[2].data.preconditions.uid, "job-uid")
  }
  const controller = new AbortController()
  const { send, calls } = fake([created, {}])
  await assert.rejects(
    prefetch(
      buildJob(input),
      (...args) => {
        controller.abort()
        return send(...args)
      },
      controller.signal
    )
  )
  assert.deepEqual(
    calls.map((c) => c.verb),
    ["create", "delete"]
  )
})

test("ambiguous create never retries, unconfirmed deletion reports failure", async () => {
  const lost = fake([new Error("lost response")])
  await assert.rejects(prefetch(buildJob(input), lost.send), /lost response/)
  assert.equal(lost.calls.length, 1)
  const leaked = fake([
    created,
    { ...created, status: { conditions: [{ type: "Complete", status: "True" }] } },
    new Error("delete failed"),
  ])
  await assert.rejects(prefetch(buildJob(input), leaked.send), /delete failed/)
})

test("CLI defaults to a local-only preview and refuses ambiguous deployment parameters", () => {
  const command = (...extra) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./prefetch-sandbox-images.mjs", import.meta.url)),
        ...Object.entries(input).flatMap(([key, value]) => ["--" + key, value]),
        ...extra,
      ],
      { encoding: "utf8", env: { PATH: "" } }
    )
  const preview = command()
  assert.equal(preview.status, 0)
  assert.deepEqual(JSON.parse(preview.stdout), buildJob(input))
  assert.notEqual(command("--unexpected").status, 0)
  assert.notEqual(command("--node", "unintended").status, 0)
  assert.notEqual(command("--namespace", "unintended").status, 0)
})

test("never certifies a completed Job with a substituted image or placement", async () => {
  const override = buildJob(input)
  override.spec.template.spec.volumes[0].image.reference = helper
  const { send, calls } = fake([
    created,
    {
      ...created,
      spec: override.spec,
      status: { conditions: [{ type: "Complete", status: "True" }] },
    },
    {},
  ])
  await assert.rejects(prefetch(buildJob(input), send), /template/)
  assert.equal(calls.at(-1).data.preconditions.uid, "job-uid")
})
