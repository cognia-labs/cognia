#!/usr/bin/env node
// Operator-only, one node per invocation. No standing controller or service credentials.
import { spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual, parseArgs } from "node:util"

const dnsLabel = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const label = /^[A-Za-z0-9](?:[-_.A-Za-z0-9]{0,61}[A-Za-z0-9])?$/
const prefix = "cognia-prefetch-"

function dns(value, field) {
  if (!value || value.length > 253 || !value.split(".").every((part) => dnsLabel.test(part))) {
    throw new Error("Invalid " + field)
  }
  return value
}

function pinned(value, field) {
  const match = /^([^/:@]+)(?::([1-9][0-9]{0,4}))?\/([a-z0-9._/-]+)@sha256:[a-f0-9]{64}$/.exec(
    value
  )
  if (
    !match ||
    Number(match[2]) > 65535 ||
    match[3].length > 255 ||
    !match[3].split("/").every((part) => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))
  )
    throw new Error("Expected a registry/repository@sha256 digest for --" + field)
  dns(match[1], field + " registry")
  return value
}

function selectors(entries) {
  const labels = new Map()
  for (const entry of entries) {
    const [key, value, extra] = entry.split("=")
    const parts = key.split("/")
    if (parts.length === 2) dns(parts.shift(), "selector prefix")
    if (
      parts.length !== 1 ||
      !label.test(parts[0]) ||
      value === undefined ||
      (value && !label.test(value)) ||
      extra !== undefined ||
      labels.has(key)
    ) {
      throw new Error("Expected unique --selector key=value labels")
    }
    labels.set(key, value)
  }
  return Object.fromEntries(labels)
}

export function buildJob(args) {
  const { namespace, node, deadline = "180" } = args
  if (!namespace || !dnsLabel.test(namespace)) throw new Error("Invalid --namespace")
  dns(node, "--node")
  if (!/^[1-9][0-9]*$/.test(deadline) || Number(deadline) > 3600) {
    throw new Error("--deadline must be between 1 and 3600 seconds")
  }
  const names = ["image", "bundle"]
  const resources = { cpu: "10m", memory: "16Mi", "ephemeral-storage": "16Mi" }
  const spec = {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    terminationGracePeriodSeconds: 2,
    ...(args["runtime-class"] !== undefined && {
      runtimeClassName: dns(args["runtime-class"], "runtime class"),
    }),
    ...(args["service-account"] !== undefined && {
      serviceAccountName: dns(args["service-account"], "service account"),
    }),
    imagePullSecrets: (args["pull-secret"] ?? []).map((name) => ({
      name: dns(name, "pull secret"),
    })),
    nodeSelector: selectors(args.selector ?? []),
    // Match the node by name without bypassing the scheduler, taints or quotas.
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            { matchFields: [{ key: "metadata.name", operator: "In", values: [node] }] },
          ],
        },
      },
    },
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 65532,
      runAsGroup: 65532,
      seccompProfile: { type: "RuntimeDefault" },
    },
    volumes: names.map((name) => ({
      name,
      image: { reference: pinned(args[name], name), pullPolicy: "IfNotPresent" },
    })),
    containers: [
      {
        name: "prefetch",
        image: pinned(args.helper, "helper"),
        imagePullPolicy: "IfNotPresent",
        command: ["/bin/busybox", "true"],
        resources: { requests: resources, limits: resources },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
        volumeMounts: names.map((name) => ({
          name,
          mountPath: "/prefetch/" + name,
          readOnly: true,
        })),
      },
    ],
  }
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { namespace, generateName: prefix },
    spec: {
      activeDeadlineSeconds: Number(deadline),
      ttlSecondsAfterFinished: 60,
      backoffLimit: 0,
      template: { spec },
    },
  }
}

function kubectl(verb, path, body) {
  const args = [verb, "--request-timeout=10s", "--raw", path]
  if (body) args.push("-f", "-")
  const child = spawnSync("kubectl", args, {
    input: body && JSON.stringify(body),
    encoding: "utf8",
    timeout: 15000,
    killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024,
  })
  if (child.error) throw child.error
  if (child.status !== 0) throw new Error("kubectl " + verb + " failed: " + child.stderr.trim())
  return JSON.parse(child.stdout)
}

// A lost create response must never be replayed. Server-side deadline and TTL
// survive client cancellation even when the client never receives the Job UID.
export async function prefetch(job, send = kubectl, signal) {
  signal?.throwIfAborted()
  const started = performance.now()
  const stop = started + (job.spec.activeDeadlineSeconds + 10) * 1000
  const collection = "/apis/batch/v1/namespaces/" + job.metadata.namespace + "/jobs"
  const created = send("create", collection + "?fieldValidation=Strict", job)
  const { name, uid } = created.metadata
  if (!uid || !name?.startsWith(prefix) || !dnsLabel.test(name))
    throw new Error("Missing created Job identity")
  const path = collection + "/" + name
  try {
    while (performance.now() < stop) {
      signal?.throwIfAborted()
      const resource = send("get", path)
      if (resource.metadata.uid !== uid) throw new Error("Prefetch Job was replaced")
      const conditions = resource.status?.conditions ?? []
      const failed = conditions.find((c) => c.type === "Failed" && c.status === "True")
      if (failed) throw new Error("Prefetch failed: " + failed.reason)
      if (conditions.some((c) => c.type === "Complete" && c.status === "True")) {
        const spec = job.spec.template.spec
        // Do not report a hit for the requested digests or node if admission
        // changed the Job template. The cluster still owns Pod-level policy.
        const actual = resource.spec?.template?.spec
        if (
          !actual ||
          !isDeepStrictEqual(actual.volumes, spec.volumes) ||
          !isDeepStrictEqual(actual.affinity, spec.affinity) ||
          !isDeepStrictEqual(actual.nodeSelector ?? {}, spec.nodeSelector) ||
          actual.runtimeClassName !== spec.runtimeClassName ||
          (actual.serviceAccountName ?? "default") !== (spec.serviceAccountName ?? "default") ||
          actual.automountServiceAccountToken !== false ||
          actual.containers?.length !== 1 ||
          actual.containers[0].image !== spec.containers[0].image ||
          !isDeepStrictEqual(actual.containers[0].command, spec.containers[0].command) ||
          !isDeepStrictEqual(actual.containers[0].volumeMounts, spec.containers[0].volumeMounts)
        ) {
          throw new Error("Prefetch Job template mismatch")
        }
        return {
          namespace: job.metadata.namespace,
          job: name,
          uid,
          node: spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution
            .nodeSelectorTerms[0].matchFields[0].values[0],
          images: spec.volumes.map((v) => v.image.reference),
          elapsedMs: Math.round(performance.now() - started),
        }
      }
      await sleep(500, undefined, { signal })
    }
    throw new Error("Prefetch deadline expired")
  } finally {
    send("delete", path, {
      kind: "DeleteOptions",
      apiVersion: "v1",
      preconditions: { uid },
      propagationPolicy: "Foreground",
    })
  }
}

async function main() {
  const string = { type: "string" }
  const repeated = { type: "string", multiple: true }
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      namespace: string,
      node: string,
      helper: string,
      image: string,
      bundle: string,
      deadline: string,
      "runtime-class": string,
      "service-account": string,
      selector: repeated,
      "pull-secret": repeated,
      execute: { type: "boolean" },
    },
  })
  const seen = new Set()
  for (const { name } of tokens) {
    if (seen.has(name) && !Array.isArray(values[name])) throw new Error("Repeated --" + name)
    seen.add(name)
  }
  const job = buildJob(values)
  if (!values.execute) return console.log(JSON.stringify(job, null, 2))
  const controller = new AbortController()
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => controller.abort())
  console.log(JSON.stringify(await prefetch(job, kubectl, controller.signal)))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
