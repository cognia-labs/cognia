// Shared by the operator CLIs. Keep both API and process deadlines, including
// time spent in kubeconfig credential plugins before the request starts.
import { spawnSync } from "node:child_process"

export const dnsLabel = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/

export function dns(value, field) {
  if (!value || value.length > 253 || !value.split(".").every((part) => dnsLabel.test(part))) {
    throw new Error("Invalid " + field)
  }
  return value
}

export function pinned(value, field) {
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

export function kubectl(verb, path, body, maxBuffer = 2 * 1024 * 1024) {
  const args = [verb, "--request-timeout=10s", "--raw", path]
  if (body) args.push("-f", "-")
  const child = spawnSync("kubectl", args, {
    input: body && JSON.stringify(body),
    encoding: "utf8",
    timeout: 15000,
    killSignal: "SIGKILL",
    maxBuffer,
  })
  if (child.error) throw child.error
  if (child.status !== 0) throw new Error("kubectl " + verb + " failed: " + child.stderr.trim())
  return JSON.parse(child.stdout)
}
