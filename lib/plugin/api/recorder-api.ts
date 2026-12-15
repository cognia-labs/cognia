import {
  clearRecorderAvailability,
  getRecorderAvailability,
  setRecorderAvailability,
  subscribeRecorderAvailability,
} from "@/lib/skills/recording/recorder-availability"
import {
  onRecordEvent,
  recordDeleteBundle,
  recordInterrupt,
  recordListCaptureTargets,
  recordListRecoverable,
  recordLoadBundle,
  recordPause,
  recordPreflight,
  recordReadAsset,
  recordResume,
  recordStart,
  recordStatus,
  recordStop,
  recordUndoLast,
} from "@/lib/skills/recording/recorder-client"
import { openRecorder, recorderStatusSnapshot } from "@/stores/skills/recorder-store"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type { PluginRecorderAPI } from "@cognia/plugin-contract/lib/plugin/api/recorder-api"
export type { PluginRecorderAPI } from "@cognia/plugin-contract/lib/plugin/api/recorder-api"

export function createRecorderAPI(pluginId: string): PluginRecorderAPI {
  const api: PluginRecorderAPI = {
    publishAvailability: () => {
      setRecorderAvailability({ available: true, pluginId })
      return () => {
        if (getRecorderAvailability().pluginId === pluginId) clearRecorderAvailability()
      }
    },
    getAvailability: getRecorderAvailability,
    subscribeAvailability: subscribeRecorderAvailability,
    preflight: recordPreflight,
    listCaptureTargets: recordListCaptureTargets,
    start: recordStart,
    pause: recordPause,
    resume: recordResume,
    undoLast: recordUndoLast,
    stop: recordStop,
    interrupt: recordInterrupt,
    status: recordStatus,
    listRecoverable: recordListRecoverable,
    loadBundle: recordLoadBundle,
    readAsset: recordReadAsset,
    deleteBundle: recordDeleteBundle,
    onEvent: onRecordEvent,
    open: openRecorder,
    statusSnapshot: recorderStatusSnapshot,
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      publishAvailability: ["native:input", "native:screen"],
      preflight: ["native:input", "native:screen"],
      listCaptureTargets: "native:screen",
      start: ["native:input", "native:screen", "media:image:write"],
      pause: "native:input",
      resume: "native:input",
      undoLast: ["native:input", "media:image:write"],
      stop: ["native:input", "media:image:write"],
      interrupt: "native:input",
      status: "native:input",
      listRecoverable: "media:image:read",
      loadBundle: "media:image:read",
      readAsset: "media:image:read",
      deleteBundle: "media:image:write",
      onEvent: "native:input",
    },
    {
      unguarded: ["getAvailability", "subscribeAvailability", "open", "statusSnapshot"],
      consentExempt: ["publishAvailability", "onEvent", "status"],
    }
  )
}
