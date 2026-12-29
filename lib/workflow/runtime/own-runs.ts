/**
 * Which unfinished runs this install may drive.
 *
 * A Host drives every run in its table. A browser or a phone runs workflows
 * too, but sync writes copies of the paired Host's runs into the same table,
 * and that Host is driving those. So these shells mark the runs they start,
 * and pick up marked runs only. An unmarked one may be a copy, so it stays
 * alone: driving it would repeat the Host's steps here.
 */

import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { getDeviceId } from "@/lib/device/device-identity"
import { hasNativeWorkflowPlane } from "./tauri-bridge"

type RunOrigin = Pick<WorkflowRunRow, "startedOnDeviceId">

/**
 * The fields that mark a run as started here. Empty on a Host, and in a process
 * without a window, which has no device id and no synced copies either.
 */
export async function ownRunMark(): Promise<RunOrigin> {
  if (hasNativeWorkflowPlane()) return {}
  const startedOnDeviceId = await getDeviceId()
  return startedOnDeviceId ? { startedOnDeviceId } : {}
}

/** A test for the runs this install may drive. */
export async function drivableRuns(): Promise<(row: RunOrigin) => boolean> {
  const { startedOnDeviceId } = await ownRunMark()
  return (row) => startedOnDeviceId === undefined || row.startedOnDeviceId === startedOnDeviceId
}
